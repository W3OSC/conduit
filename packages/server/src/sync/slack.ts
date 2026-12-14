import { WebClient } from '@slack/web-api';
import { SocketModeClient, LogLevel } from '@slack/socket-mode';
import { getDb } from '../db/client.js';
import { slackMessages, syncState, syncRuns, errorLog, accounts } from '../db/schema.js';
import { eq, and, desc, sql } from 'drizzle-orm';
import { broadcast } from '../websocket/hub.js';
import {
  syncSlackContacts, upsertContactFromMessage, getContactCriteria,
} from './contacts.js';
import { getSourceAllowlist, isChannelInSyncScope } from './source-filters.js';

export interface SlackConfig {
  token: string;           // xoxp- user token
  appToken?: string;       // xapp- app-level token for Socket Mode
}

interface SlackChannelInfo {
  id: string;
  name: string;
  type: 'im' | 'mpim' | 'public_channel' | 'private_channel';
  isMember?: boolean;
}

/** One thread message as served by GET /agent/slack/thread (docs/api.md). */
export interface SlackThreadMessage {
  ts: string;
  threadTs: string | null;
  userId: string;
  userName: string;
  content: string;
  timestamp: string;
}

export class SlackSync {
  private client: WebClient;
  private socketClient: SocketModeClient | null = null;
  private config: SlackConfig;
  private userCache = new Map<string, string>();
  private channelCache = new Map<string, string>();
  private syncRunId: number | null = null;
  private _cancelRequested = false;
  private lastRepliesCallAt = 0;
  public connected = false;
  public accountInfo: {
    userId: string; displayName: string;
    botId?: string; teamId?: string; teamName?: string;
  } | null = null;
  get isSocketMode(): boolean { return this.socketClient !== null; }

  cancelSync(): void {
    this._cancelRequested = true;
    try {
      const db = getDb();
      db.update(syncRuns)
        .set({ status: 'cancelled', finishedAt: new Date().toISOString() })
        .where(and(eq(syncRuns.source, 'slack'), eq(syncRuns.status, 'running')))
        .run();
      broadcast({ type: 'sync:progress', data: { service: 'slack', status: 'idle' } });
    } catch { /* ignore */ }
  }

  constructor(config: SlackConfig) {
    this.config = config;
    this.client = new WebClient(config.token);
  }

  async authenticate(): Promise<boolean> {
    try {
      const auth = await this.client.auth.test();
      if (!auth.ok) return false;
      const authExtra = auth as { bot_id?: string; team_id?: string; team?: string };
      this.accountInfo = {
        userId: auth.user_id as string,
        displayName: (auth.user as string) || auth.user_id as string,
        botId: authExtra.bot_id,
        teamId: authExtra.team_id,
        teamName: authExtra.team,
      };
      const db = getDb();
      const existing = db.select().from(accounts)
        .where(and(eq(accounts.source, 'slack'), eq(accounts.accountId, auth.user_id as string)))
        .get();
      if (!existing) {
        db.insert(accounts).values({
          source: 'slack',
          accountId: auth.user_id as string,
          displayName: auth.user as string,
          lastSync: new Date().toISOString(),
        }).run();
      } else {
        db.update(accounts).set({ lastSync: new Date().toISOString() })
          .where(eq(accounts.id, existing.id)).run();
      }
      return true;
    } catch (e) {
      console.error('[slack] Auth failed:', e);
      return false;
    }
  }

  /**
   * Apply the user's channel allowlist (slack.syncChannels). 1:1 DMs are
   * always synced; channels, private channels and group DMs are dropped
   * unless allowlisted. No allowlist = everything.
   */
  private filterAllowedChannels(channels: SlackChannelInfo[]): SlackChannelInfo[] {
    const allowed = getSourceAllowlist('slack');
    if (!allowed) return channels;
    return channels.filter((ch) => ch.type === 'im' || allowed.has(ch.id));
  }

  // getChannels walks conversations.list (+ a members call per MPIM) — Tier 2
  // API budget. A short memo keeps per-request callers (/agent/slack/directory)
  // from re-walking an unchanged workspace.
  private channelsMemo: { at: number; data: SlackChannelInfo[] } | null = null;
  private static readonly CHANNELS_MEMO_TTL_MS = 60_000;

  async getChannels(force = false): Promise<SlackChannelInfo[]> {
    if (!force && this.channelsMemo && Date.now() - this.channelsMemo.at < SlackSync.CHANNELS_MEMO_TTL_MS) {
      return this.channelsMemo.data;
    }
    const channels: SlackChannelInfo[] = [];
    let cursor: string | undefined;
    do {
      const res = await this.client.conversations.list({
        cursor,
        types: 'public_channel,private_channel,mpim,im',
        limit: 200,
        exclude_archived: true,
      });
      for (const ch of (res.channels || [])) {
        let name = ch.name || ch.id || 'unknown';
        let type: SlackChannelInfo['type'] = 'public_channel';
        if (ch.is_im) {
          type = 'im';
          // Resolve DM username
          if (ch.user) name = await this.resolveUser(ch.user);
        } else if (ch.is_mpim) {
          type = 'mpim';
          // Resolve MPDM name to a list of participant usernames (excluding self).
          // Resolve all members in parallel to avoid sequential await per member.
          if (ch.id) {
            try {
              const membersRes = await this.client.conversations.members({ channel: ch.id });
              const memberIds = (membersRes.members || []) as string[];
              const myUserId = this.accountInfo?.userId;
              const otherIds = memberIds.filter((id) => !myUserId || id !== myUserId);
              const resolvedNames = await Promise.all(otherIds.map((id) => this.resolveUser(id)));
              if (resolvedNames.length > 0) name = resolvedNames.join(', ');
            } catch {
              // keep raw name on error
            }
          }
        } else if (ch.is_private) {
          type = 'private_channel';
        }
        if (ch.id) {
          channels.push({ id: ch.id, name, type, isMember: ch.is_member ?? (type === 'im' || type === 'mpim') });
          this.channelCache.set(ch.id, name);
        }
      }
      cursor = (res.response_metadata as { next_cursor?: string })?.next_cursor || undefined;
    } while (cursor);
    this.channelsMemo = { at: Date.now(), data: channels };
    return channels;
  }

  async resolveUser(userId: string): Promise<string> {
    if (this.userCache.has(userId)) return this.userCache.get(userId)!;
    // B… bot ids are never valid users.info targets — don't burn an API
    // call that can only fail.
    if (!/^[UW]/.test(userId)) {
      this.userCache.set(userId, userId);
      return userId;
    }
    try {
      const info = await this.client.users.info({ user: userId });
      const name = (info.user as { real_name?: string; name?: string })?.real_name
        || (info.user as { name?: string })?.name
        || userId;
      this.userCache.set(userId, name);
      return name;
    } catch {
      // Negative-cache: an unknown id stays unknown for this process — the
      // alternative is one doomed users.info round trip per sighting.
      this.userCache.set(userId, userId);
      return userId;
    }
  }

  async fetchChannelMessages(
    channelId: string,
    channelName: string,
    since?: string,
    onProgress?: (count: number) => void,
  ): Promise<number> {
    const db = getDb();
    let saved = 0;
    let cursor: string | undefined;
    let maxTs: string | undefined;

    // Slack's `oldest` param wants Unix epoch seconds ("1234567890.123"), but
    // our cursor is stored as an ISO string — passing it raw made the filter
    // meaningless and every "incremental" sync re-walked full history.
    const sinceEpoch = since && Number.isFinite(Date.parse(since))
      ? (Date.parse(since) / 1000).toFixed(3)
      : undefined;

    do {
      if (this._cancelRequested) break;

      const res = await this.client.conversations.history({
        channel: channelId,
        limit: 200,
        ...(sinceEpoch ? { oldest: sinceEpoch } : {}),
        ...(cursor ? { cursor } : {}),
      } as Parameters<typeof this.client.conversations.history>[0]);
      if (!res.ok) break;

      for (const msg of (res.messages || [])) {
        if (msg.type !== 'message' || msg.subtype) continue;
        const ts = msg.ts || '';
        const userId = msg.user || msg.bot_id || '';
        const userName = userId ? await this.resolveUser(userId) : 'Unknown';
        const timestamp = ts
          ? new Date(parseFloat(ts) * 1000).toISOString()
          : new Date().toISOString();

        // Combine Slack attachments (rich previews) and files (uploaded images/files)
        type SlackMsg = { attachments?: unknown[]; files?: Array<{ url_private?: string; permalink?: string; thumb_480?: string; thumb_360?: string; name?: string; mimetype?: string; filetype?: string; original_w?: number; original_h?: number }> };
        const slackMsg = msg as SlackMsg;
        const slackFiles = (slackMsg.files || []).map((f) => ({
          url: f.url_private || f.permalink || '',
          proxyURL: f.thumb_480 || f.thumb_360 || f.url_private || '',
          filename: f.name || '',
          contentType: f.mimetype || '',
          filetype: f.filetype || '',
          width: f.original_w ?? null,
          height: f.original_h ?? null,
        }));
        const combinedAttachments = slackFiles.length
          ? JSON.stringify({ files: slackFiles, richAttachments: slackMsg.attachments || [] })
          : (slackMsg.attachments ? JSON.stringify({ files: [], richAttachments: slackMsg.attachments }) : null);

        // conversations.history sets thread_ts == ts on roots that have
        // replies; normalise to null so "threadTs != null" means "is a
        // reply" on every ingest path (realtime roots carry no thread_ts).
        const threadTs = msg.thread_ts && msg.thread_ts !== ts ? msg.thread_ts : null;
        const result = db.insert(slackMessages).values({
          accountId: this.accountInfo?.userId,
          messageId: ts,
          channelId,
          channelName,
          userId,
          userName,
          content: msg.text || '',
          attachments: combinedAttachments,
          threadTs,
          timestamp,
          rawJson: JSON.stringify(msg),
        }).onConflictDoNothing().run();
        if (result.changes > 0) saved++;
        if (!maxTs || timestamp > maxTs) maxTs = timestamp;

        // conversations.history NEVER returns thread replies — only roots.
        // Without this walk, every reply posted while the socket was down
        // is silently lost forever (selectively: non-threaded messages in
        // the same window survive, so the gap is invisible).
        const replyCount = (msg as { reply_count?: number }).reply_count ?? 0;
        const latestReply = (msg as { latest_reply?: string }).latest_reply;
        const repliesAreNew = !sinceEpoch
          || (latestReply ? parseFloat(latestReply) >= parseFloat(sinceEpoch) : true);
        if (msg.thread_ts === ts && replyCount > 0 && repliesAreNew
          && !this.threadUpToDate(channelId, ts, latestReply)) {
          saved += await this.backfillThreadReplies(channelId, channelName, ts);
          await sleep(200);
        }

        // Progress is updated per-channel in initialFullSync, not per-message
      }

      onProgress?.(saved);
      cursor = (res.response_metadata as { next_cursor?: string })?.next_cursor || undefined;

      // Rate limit: short sleep between pages
      await sleep(500);
    } while (cursor);

    // Update sync state. The cursor is the max MESSAGE timestamp seen (never
    // wall-clock, which would skip anything delivered late), and it only moves
    // forward — the previous version froze it at first-sync time forever.
    const nowIso = new Date().toISOString();
    db.insert(syncState).values({
      source: 'slack',
      accountId: this.accountInfo?.userId,
      chatId: channelId,
      chatName: channelName,
      lastMessageTs: maxTs ?? since ?? null,
      lastFetchedAt: nowIso,
      isFullSync: true,
      messageCount: saved,
    }).onConflictDoUpdate({
      target: [syncState.source, syncState.chatId, syncState.accountId],
      set: {
        lastFetchedAt: nowIso,
        messageCount: saved,
        lastMessageTs: sql`MAX(COALESCE(${syncState.lastMessageTs}, ''), COALESCE(excluded.last_message_ts, ''))`,
      },
    }).run();

    return saved;
  }

  /**
   * True when every reply Slack reports for a thread is already stored, so
   * the conversations.replies walk can be skipped. Without this, every boot's
   * catch-up sync re-walked EVERY thread it paged over — the burst behind the
   * "rate limit was exceeded (conversations.replies)" log spam.
   */
  private threadUpToDate(channelId: string, rootTs: string, latestReply?: string): boolean {
    if (!latestReply) return false;
    const row = getDb().select({ max: sql<string | null>`MAX(${slackMessages.messageId})` })
      .from(slackMessages)
      .where(and(eq(slackMessages.channelId, channelId), eq(slackMessages.threadTs, rootTs)))
      .get();
    return !!row?.max && parseFloat(row.max) >= parseFloat(latestReply);
  }

  /**
   * Space out conversations.replies calls instance-wide. Slack rate-limits
   * this method aggressively for non-Marketplace apps; the SDK does retry on
   * 429, but each burst still stalls sync for the full retry-after window.
   */
  private async paceReplies(): Promise<void> {
    const REPLIES_MIN_GAP_MS = 1200;
    const wait = this.lastRepliesCallAt + REPLIES_MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastRepliesCallAt = Date.now();
  }

  /**
   * Store a threaded root's replies (catch-up path; the realtime handler
   * receives replies as ordinary message events). Insert-only, conflict-safe.
   */
  private async backfillThreadReplies(
    channelId: string,
    channelName: string,
    rootTs: string,
  ): Promise<number> {
    const db = getDb();
    let saved = 0;
    let cursor: string | undefined;
    try {
      do {
        await this.paceReplies();
        const res = await this.client.conversations.replies({
          channel: channelId, ts: rootTs, limit: 200, ...(cursor ? { cursor } : {}),
        });
        if (!res.ok) break;
        for (const msg of (res.messages || [])) {
          const ts = msg.ts || '';
          if (!ts || ts === rootTs || msg.type !== 'message') continue;
          const userId = msg.user || msg.bot_id || '';
          const result = db.insert(slackMessages).values({
            accountId: this.accountInfo?.userId,
            messageId: ts,
            channelId,
            channelName,
            userId,
            userName: userId ? await this.resolveUser(userId) : 'Unknown',
            content: msg.text || '',
            attachments: null,
            threadTs: rootTs,
            timestamp: new Date(parseFloat(ts) * 1000).toISOString(),
            rawJson: JSON.stringify(msg),
          }).onConflictDoNothing().run();
          if (result.changes > 0) saved++;
        }
        cursor = (res.response_metadata as { next_cursor?: string })?.next_cursor || undefined;
        if (cursor) await sleep(300);
      } while (cursor);
    } catch (e) {
      console.error(`[slack] Thread backfill failed for ${channelId}/${rootTs}:`, e);
    }
    return saved;
  }

  /** Advance the per-channel cursor from a realtime event (monotonic). */
  private advanceCursor(channelId: string, channelName: string, timestamp: string): void {
    const db = getDb();
    db.insert(syncState).values({
      source: 'slack',
      accountId: this.accountInfo?.userId,
      chatId: channelId,
      chatName: channelName,
      lastMessageTs: timestamp,
      lastFetchedAt: new Date().toISOString(),
    }).onConflictDoUpdate({
      target: [syncState.source, syncState.chatId, syncState.accountId],
      set: {
        lastFetchedAt: new Date().toISOString(),
        lastMessageTs: sql`MAX(COALESCE(${syncState.lastMessageTs}, ''), excluded.last_message_ts)`,
      },
    }).run();
  }

  async initialFullSync(onProgress?: (service: string, chat: string, saved: number) => void): Promise<void> {
    const db = getDb();
    this._cancelRequested = false;
    const runId = db.insert(syncRuns).values({
      source: 'slack',
      syncType: 'full',
      status: 'running',
      startedAt: new Date().toISOString(),
    }).run().lastInsertRowid as number;
    this.syncRunId = runId;

    broadcast({ type: 'sync:progress', data: { service: 'slack', status: 'running', type: 'full' } });

    try {
      const channels = this.filterAllowedChannels(await this.getChannels(true));
      let totalSaved = 0;
      let totalChats = 0;

      const updateProgress = () => {
        db.update(syncRuns)
          .set({ messagesSaved: totalSaved, chatsVisited: totalChats })
          .where(eq(syncRuns.id, runId)).run();
        broadcast({ type: 'sync:progress', data: { service: 'slack', status: 'running', type: 'full', messagesSaved: totalSaved, chatsVisited: totalChats } });
      };

      for (const ch of channels) {
        if (this._cancelRequested) break;
        const existing = db.select().from(syncState)
          .where(and(eq(syncState.source, 'slack'), eq(syncState.chatId, ch.id)))
          .get();
        const since = existing?.lastMessageTs || undefined;

        const saved = await this.fetchChannelMessages(ch.id, ch.name, since, (count) => {
          onProgress?.('slack', ch.name, count);
        });
        totalSaved += saved;
        totalChats++;
        updateProgress();
        await sleep(300);
      }

      if (this._cancelRequested) {
        db.update(syncRuns).set({ status: 'cancelled', finishedAt: new Date().toISOString(), messagesSaved: totalSaved, chatsVisited: totalChats })
          .where(eq(syncRuns.id, runId)).run();
        broadcast({ type: 'sync:progress', data: { service: 'slack', status: 'idle' } });
        console.log('[slack] Sync cancelled');
      } else {
        db.update(syncRuns).set({
          status: 'success',
          messagesSaved: totalSaved,
          chatsVisited: totalChats,
          finishedAt: new Date().toISOString(),
        }).where(eq(syncRuns.id, runId)).run();
        broadcast({ type: 'sync:progress', data: { service: 'slack', status: 'success', messagesSaved: totalSaved } });
        // Contact sync — runs after messages so criteria flags can use message history
        try {
          const criteria = getContactCriteria('slack');
          if (criteria.enabled && this.accountInfo) {
            const contactCount = await syncSlackContacts(
              this.client as Parameters<typeof syncSlackContacts>[0],
              this.accountInfo.userId,
              criteria,
            );
            console.log(`[slack] Contact sync complete: ${contactCount} contacts`);
          }
        } catch (ce) {
          console.error('[slack] Contact sync error:', ce);
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      db.update(syncRuns).set({
        status: 'error',
        errorMessage: msg,
        finishedAt: new Date().toISOString(),
      }).where(eq(syncRuns.id, runId)).run();
      broadcast({ type: 'sync:progress', data: { service: 'slack', status: 'error', error: msg } });
    }

    this.syncRunId = null;
  }

  async startSocketMode(): Promise<void> {
    if (!this.config.appToken) {
      console.warn('[slack] No app token — Socket Mode disabled. Using polling instead.');
      this.startPolling();
      return;
    }

    this.socketClient = new SocketModeClient({
      appToken: this.config.appToken,
      logLevel: LogLevel.ERROR,
    });

    this.socketClient.on('message', async ({ event, ack }: { event: Record<string, unknown>; ack: () => void }) => {
      ack();
      if (!event || event.subtype) return;

      const channelId = event.channel as string;
      const channelType = event.channel_type as string || '';
      const isDm = channelType === 'im';

      // Sync-scope allowlist: non-DM conversations outside the configured
      // channel selection are dropped entirely (not stored, not broadcast).
      if (!isDm) {
        const allowed = getSourceAllowlist('slack');
        if (allowed && !allowed.has(channelId)) return;
      }

      const ts = event.ts as string || '';
      const userId = (event.user as string) || '';
      const userName = userId ? await this.resolveUser(userId) : 'Unknown';
      const channelName = this.channelCache.get(channelId) || channelId;

      const db = getDb();
      const timestamp = ts ? new Date(parseFloat(ts) * 1000).toISOString() : new Date().toISOString();
      type SlackEvent = { files?: Array<{ url_private?: string; permalink?: string; thumb_480?: string; thumb_360?: string; name?: string; mimetype?: string; filetype?: string; original_w?: number; original_h?: number }>; attachments?: unknown[] };
      const slackEvent = event as SlackEvent;
      const liveFiles = (slackEvent.files || []).map((f) => ({
        url: f.url_private || '', proxyURL: f.thumb_480 || f.thumb_360 || f.url_private || '',
        filename: f.name || '', contentType: f.mimetype || '', filetype: f.filetype || '',
        width: f.original_w ?? null, height: f.original_h ?? null,
      }));
      const liveAttachments = liveFiles.length
        ? JSON.stringify({ files: liveFiles, richAttachments: slackEvent.attachments || [] })
        : (slackEvent.attachments ? JSON.stringify({ files: [], richAttachments: slackEvent.attachments }) : null);

      const threadTs = (event.thread_ts as string) || null;
      const result = db.insert(slackMessages).values({
        accountId: this.accountInfo?.userId,
        messageId: ts,
        channelId,
        channelName,
        userId,
        userName,
        content: (event.text as string) || '',
        attachments: liveAttachments,
        threadTs,
        timestamp,
        rawJson: JSON.stringify(event),
      }).onConflictDoNothing().run();

      // Broadcast for real-time display in open conversations
      broadcast({
        type: 'message:new',
        data: {
          source: 'slack',
          messageId: ts,
          channelId,
          channelName,
          userId,
          userName,
          content: event.text,
          threadTs,
          timestamp,
        },
      });

      if (result.changes > 0) {
        this.advanceCursor(channelId, channelName, timestamp);
        if (userId && userId !== this.accountInfo?.userId) {
          upsertContactFromMessage({
            source: 'slack',
            platformId: userId,
            accountId: this.accountInfo?.userId,
            displayName: userName,
            isDm,
            isSmallGroup: false,
            isOwnedGroup: false,
            timestamp,
          });
        }
      }
    });

    // Reaction events (needs reaction_added/reaction_removed in the app's
    // Socket Mode event subscriptions + reactions:read scope). Payloads are
    // tiny and self-contained — reactions are not stored locally, so the
    // broadcast is the only surface they exist on.
    const relayReaction = (kind: 'reaction:added' | 'reaction:removed') =>
      async ({ event, ack }: { event: Record<string, unknown>; ack: () => void }) => {
        ack();
        try {
          const item = (event?.item as { type?: string; channel?: string; ts?: string }) || {};
          if (item.type !== 'message' || !item.channel || !item.ts) return;
          // Same sync-scope rule as messages: drop non-DM channels outside the allowlist.
          if (!isChannelInSyncScope('slack', item.channel)) return;
          broadcast({
            type: kind,
            data: {
              source: 'slack',
              channelId: item.channel,
              messageTs: item.ts,
              emoji: (event.reaction as string) || '',
              userId: (event.user as string) || '',
              itemUserId: (event.item_user as string) || '',
            },
          });
        } catch (e) {
          // An async EventEmitter listener must not reject (unhandled
          // rejection); reactions are relay-only, so log and move on.
          console.error('[slack] Reaction relay failed:', e);
        }
      };
    this.socketClient.on('reaction_added', relayReaction('reaction:added'));
    this.socketClient.on('reaction_removed', relayReaction('reaction:removed'));

    await this.socketClient.start();
    this.connected = true;
    broadcast({ type: 'connection:status', data: { service: 'slack', status: 'connected', mode: 'socket' } });
    console.log('[slack] Socket Mode connected');
  }

  private pollingInterval: ReturnType<typeof setInterval> | null = null;
  private pollInFlight = false;

  private startPolling(): void {
    // Fallback: poll every 2 minutes when no app token
    this.pollingInterval = setInterval(async () => {
      if (this.pollInFlight) return; // previous cycle still running
      this.pollInFlight = true;
      try {
        const channels = this.filterAllowedChannels(await this.getChannels());
        for (const ch of channels) {
          const db = getDb();
          const state = db.select().from(syncState)
            .where(and(eq(syncState.source, 'slack'), eq(syncState.chatId, ch.id)))
            .get();
          await this.fetchChannelMessages(ch.id, ch.name, state?.lastMessageTs || undefined);
          await sleep(200);
        }
      } catch (e) {
        console.error('[slack] Polling error:', e);
      } finally {
        this.pollInFlight = false;
      }
    }, 2 * 60 * 1000);
    this.connected = true;
    broadcast({ type: 'connection:status', data: { service: 'slack', status: 'connected', mode: 'polling' } });
  }

  async sendMessage(
    channelId: string,
    text: string,
    attachments: Array<{ filename: string; mime: string; data: string }> = [],
    opts: { threadTs?: string } = {},
  ): Promise<{ channel: string; ts?: string }> {
    const threadArg = opts.threadTs ? { thread_ts: opts.threadTs } : {};
    if (!attachments.length) {
      const res = await this.client.chat.postMessage({ channel: channelId, text, ...threadArg });
      return { channel: (res.channel as string) || channelId, ts: res.ts as string | undefined };
    }
    // files.uploadV2 needs a real channel id — unlike postMessage it does not
    // auto-open a DM from a user id, so resolve U/W ids to their DM channel.
    let channel = channelId;
    if (/^[UW]/.test(channelId)) {
      const opened = await this.client.conversations.open({ users: channelId });
      channel = opened.channel?.id ?? channelId;
    }
    await this.client.filesUploadV2({
      channel_id: channel,
      initial_comment: text || undefined,
      ...threadArg,
      file_uploads: attachments.map((a) => ({
        file: Buffer.from(a.data, 'base64'),
        filename: a.filename,
      })),
    });
    // uploadV2's completion response does not reliably surface the message ts.
    return { channel };
  }

  /** Add or remove an emoji reaction. Tolerates already/no-reaction races. */
  async setReaction(channelId: string, ts: string, emoji: string, remove = false): Promise<void> {
    const name = emoji.replace(/^:+|:+$/g, '');
    try {
      if (remove) await this.client.reactions.remove({ channel: channelId, timestamp: ts, name });
      else await this.client.reactions.add({ channel: channelId, timestamp: ts, name });
    } catch (e) {
      const code = (e as { data?: { error?: string } })?.data?.error;
      if (code === 'already_reacted' || code === 'no_reaction') return;
      throw e;
    }
  }

  /**
   * Live read of a thread, root first then the NEWEST `limit - 1` replies
   * (a responding agent needs the fresh tail, not the stale head). Pages
   * conversations.replies — Slack serves a thread oldest-first.
   */
  async fetchThread(channelId: string, threadTs: string, limit = 50): Promise<SlackThreadMessage[]> {
    const raw: Array<{ ts?: string; thread_ts?: string; user?: string; bot_id?: string; text?: string; type?: string; username?: string }> = [];
    let cursor: string | undefined;
    do {
      await this.paceReplies();
      const res = await this.client.conversations.replies({
        channel: channelId, ts: threadTs, limit: 200, ...(cursor ? { cursor } : {}),
      });
      if (!res.ok) break;
      for (const msg of (res.messages || [])) {
        if (msg.type === 'message') raw.push(msg);
      }
      cursor = (res.response_metadata as { next_cursor?: string })?.next_cursor || undefined;
      if (cursor) await sleep(300);
    } while (cursor && raw.length < 1000);

    const root = raw.filter((m) => m.ts === threadTs);
    const replies = raw.filter((m) => m.ts !== threadTs);
    const tail = replies.slice(Math.max(0, replies.length - Math.max(1, limit - root.length)));
    const windowed = [...root, ...tail];

    // Resolve distinct authors in parallel off the warm cache (the same
    // idiom getChannels uses for mpim members).
    const ids = [...new Set(windowed.map((m) => m.user || m.bot_id || '').filter(Boolean))];
    await Promise.all(ids.map((id) => this.resolveUser(id)));

    const out: SlackThreadMessage[] = [];
    for (const msg of windowed) {
      const userId = msg.user || msg.bot_id || '';
      out.push({
        ts: msg.ts || '',
        threadTs: msg.thread_ts && msg.thread_ts !== msg.ts ? msg.thread_ts : null,
        userId,
        userName: userId
          ? this.userCache.get(userId) || msg.username || userId
          : msg.username || 'Unknown',
        content: msg.text || '',
        timestamp: msg.ts ? new Date(parseFloat(msg.ts) * 1000).toISOString() : '',
      });
    }
    return out;
  }

  async getLatestDM(): Promise<{ channelName: string; content: string; timestamp: string } | null> {
    const channels = await this.getChannels();
    const dms = channels.filter((c) => c.type === 'im');
    for (const dm of dms) {
      const res = await this.client.conversations.history({ channel: dm.id, limit: 1 });
      if (res.messages && res.messages.length > 0) {
        const msg = res.messages[0];
        return {
          channelName: dm.name,
          content: msg.text || '',
          timestamp: msg.ts ? new Date(parseFloat(msg.ts) * 1000).toISOString() : '',
        };
      }
    }
    return null;
  }

  async getLatestChannelMessage(): Promise<{ channelName: string; content: string; timestamp: string } | null> {
    const channels = await this.getChannels();
    const publicChannels = channels.filter((c) => (c.type === 'public_channel' || c.type === 'private_channel') && c.isMember !== false);
    for (const ch of publicChannels) {
      const res = await this.client.conversations.history({ channel: ch.id, limit: 1 });
      if (res.messages && res.messages.length > 0) {
        const msg = res.messages[0];
        return {
          channelName: ch.name,
          content: msg.text || '',
          timestamp: msg.ts ? new Date(parseFloat(msg.ts) * 1000).toISOString() : '',
        };
      }
    }
    return null;
  }

  async sendSelf(text: string): Promise<boolean> {
    if (!this.accountInfo) return false;
    try {
      const dm = await this.client.conversations.open({ users: this.accountInfo.userId });
      const channelId = (dm.channel as { id: string })?.id;
      if (!channelId) return false;
      await this.client.chat.postMessage({ channel: channelId, text });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sends a message to self and returns the channel ID + message timestamp,
   * which can be used to delete it after the realtime test completes.
   * Only used by the test runner — bypasses outbox intentionally.
   */
  async sendSelfWithToken(text: string): Promise<{ channelId: string; ts: string } | null> {
    if (!this.accountInfo) throw new Error('Not authenticated — accountInfo is missing');
    const dm = await this.client.conversations.open({ users: this.accountInfo.userId });
    const channelId = (dm.channel as { id: string })?.id;
    if (!channelId) throw new Error('conversations.open did not return a channel ID');
    const res = await this.client.chat.postMessage({ channel: channelId, text });
    const ts = (res as { ts?: string }).ts;
    if (!ts) throw new Error('chat.postMessage did not return a timestamp');
    return { channelId, ts };
  }

  /**
   * Deletes a specific message sent by this account.
   * Includes a safety check: verifies the message content matches the expected
   * token before deleting. Only deletes a single message. Test-runner only.
   */
  async deleteSelfMessage(channelId: string, ts: string, expectedToken: string): Promise<boolean> {
    try {
      // Safety: fetch the message and verify it is ours and matches the token
      const history = await this.client.conversations.history({
        channel: channelId, latest: ts, limit: 1, inclusive: true,
      });
      const msg = (history.messages as Array<{ ts: string; text: string; user?: string }> | undefined)?.[0];
      if (!msg || msg.ts !== ts) return false;
      if (!msg.text?.includes(expectedToken)) return false;
      if (this.accountInfo && msg.user && msg.user !== this.accountInfo.userId) return false;
      await this.client.chat.delete({ channel: channelId, ts });
      return true;
    } catch {
      return false;
    }
  }

  async disconnect(): Promise<void> {
    if (this.socketClient) {
      await this.socketClient.disconnect();
      this.socketClient = null;
    }
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval);
      this.pollingInterval = null;
    }
    this.connected = false;
    broadcast({ type: 'connection:status', data: { service: 'slack', status: 'disconnected' } });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
