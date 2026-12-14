// Account-attributed, cursor-based reads for downstream inboxes. Never infer the
// source account from whichever login happens to be online during the read.
import { Router } from 'express';
import { getSqlite } from '../db/client.js';
import { optionalAuth, trackAiCall, writeAuditLog, type AuthedRequest } from '../auth/middleware.js';
import type { DiscordFineGrained } from '../db/schema.js';
import { isChannelInSyncScope, canonicalTelegramChatId, getSourceAllowlist } from '../sync/source-filters.js';
import { filterReadIds, filterEnabledSources, filterGmailByLabels, resolveTwitterReadPerms, resolveEffectiveFineGrained } from './permissions-utils.js';
import { z, messageSourceSchema, type MessageSource, requiredString, offsetSchema, limitSchema, queryOf, validateQuery } from './validate.js';
import { documentRoute } from './openapi-registry.js';

const query = z.object({
  source: messageSourceSchema,
  account_id: requiredString('account_id'),
  after_id: offsetSchema(),
  stream_id: z.string().optional(),
  limit: limitSchema(100, 200),
}).strict();

documentRoute({ method: 'get', path: '/activity/receipts', query });
const router = Router();

type Row = {
  rowId: number; messageId: string; chatId: string; senderName: string | null; senderId: string | null;
  content: string | null; timestamp: string | null; guildId: string | null; chatType: string | null;
  labels: string | null;
};

const stored = `SELECT id AS rowId, message_id AS messageId, chat_id AS chatId,
  sender AS senderName, sender_id AS senderId, content, timestamp, guild_id AS guildId, chat_type AS chatType, NULL AS labels
  FROM account_receipts WHERE source=? AND account_id=? AND id>? ORDER BY id LIMIT ?`;
const twitter = `SELECT id AS rowId, message_id AS messageId, conversation_id AS chatId,
  COALESCE(sender_handle,sender_name,sender_id) AS senderName, sender_id AS senderId, text AS content,
  created_at AS timestamp,NULL AS guildId,NULL AS chatType,NULL AS labels
  FROM twitter_dms WHERE account_id=? AND id>? ORDER BY id LIMIT ?`;
const gmail = `SELECT id AS rowId, gmail_id AS messageId, thread_id AS chatId,
  COALESCE(from_name,from_address) AS senderName, from_address AS senderId, snippet AS content,
  internal_date AS timestamp,NULL AS guildId,NULL AS chatType,labels
  FROM gmail_messages WHERE account_id=? AND id>? ORDER BY id LIMIT ?`;

function mailLabels(r: Row): string[] {
  try { const v: unknown = JSON.parse(r.labels ?? '[]'); return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []; }
  catch { return []; }
}

function scopedRows(source: MessageSource, rows: Row[], key: number | null): Row[] {
  if (source === 'gmail') return filterGmailByLabels(rows, mailLabels, key);
  if (source === 'twitter') return rows;
  const granted = new Set(filterReadIds(source, [...new Set(rows.map(r => r.chatId))], key));
  const discord = source === 'discord' && key ? resolveEffectiveFineGrained('discord', key) as DiscordFineGrained | null : null;
  const telegram = source === 'telegram' ? getSourceAllowlist('telegram') : null;
  const telegramIds = telegram && new Set([...telegram].map(canonicalTelegramChatId));
  return rows.filter(r => {
    if (!granted.has(r.chatId)) return false;
    if (source === 'telegram') return !telegramIds || r.chatType === 'private' || r.chatType === 'user'
      || (!r.chatType && Number(r.chatId) > 0 && Number(r.chatId) < 1e12) || telegramIds.has(canonicalTelegramChatId(r.chatId));
    if (source === 'discord') {
      if (discord?.readGuildIds?.length && r.guildId && !discord.readGuildIds.includes(r.guildId)) return false;
      return isChannelInSyncScope('discord', r.guildId ?? r.chatId, !r.guildId);
    }
    return isChannelInSyncScope('slack', r.chatId);
  });
}

export function receiptPage(source: MessageSource, account: string, after: number, limit: number, key: number | null, previousStream?: string) {
  const db = getSqlite();
  const { value: streamId } = db.prepare("SELECT value FROM settings WHERE key='receiptStreamId'").get() as { value: string };
  if (previousStream !== streamId) after = 0;
  const raw = (source === 'twitter' || source === 'gmail'
    ? db.prepare(source === 'twitter' ? twitter : gmail).all(account, after, limit + 1)
    : db.prepare(stored).all(source, account, after, limit + 1)) as Row[];
  const page = raw.slice(0, limit);
  const items = scopedRows(source, page, key).filter(r => r.content?.trim() && r.senderId?.trim() && r.timestamp && r.chatId?.trim() && r.messageId?.trim()).map(r => ({
    type: source === 'gmail' ? 'email' : 'message', source, accountId: account,
    chatId: r.chatId, messageId: r.messageId, senderName: r.senderName?.trim() || r.senderId!,
    senderId: r.senderId, content: r.content, timestamp: r.timestamp,
    isMe: source === 'gmail' ? mailLabels(r).includes('SENT') || r.senderId!.toLowerCase() === account.toLowerCase() : r.senderId === account,
  }));
  return { version: 1, streamId, source, accountId: account, items, nextCursor: page.at(-1)?.rowId ?? after, hasMore: raw.length > limit };
}

router.get('/activity/receipts', optionalAuth, trackAiCall, validateQuery(query), (req, res) => {
  const { source, account_id: account, after_id: after, stream_id: previousStream, limit } = queryOf(query, req);
  const actor = req as AuthedRequest;
  const key = actor.apiKey?.id ?? null;
  if (!filterEnabledSources([source], key).length || (source === 'twitter' && key && !resolveTwitterReadPerms(key).readDms)) {
    return res.status(403).json({ error: 'Reading messages from this source is not permitted' });
  }
  const page = receiptPage(source, account, after, limit, key, previousStream);
  writeAuditLog('read', actor.actor, { apiKeyId: key ?? undefined, detail: { type: 'account_receipts', source, count: page.items.length } });
  res.json(page);
});

export default router;
