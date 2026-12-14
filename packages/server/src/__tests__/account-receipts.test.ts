import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, expect, it } from 'vitest';

process.env.DATABASE_PATH = join(mkdtempSync(join(tmpdir(), 'conduit-receipts-')), 'test.db');
const { runMigrations, getSqlite } = await import('../db/client.js');
const { receiptPage } = await import('../api/account-receipts.js');

beforeAll(async () => { await runMigrations(); });

it('records source accounts at observation and keeps identical native keys on distinct accounts', () => {
  const db = getSqlite();
  const insert = db.prepare(`INSERT INTO telegram_messages
    (account_id,message_id,chat_id,sender_id,sender_name,content,timestamp,chat_type)
    VALUES (?,1,999,?,'Buyer',?,'2026-12-01T00:00:00Z','private') ON CONFLICT DO NOTHING`);
  insert.run(null, 1, 'legacy row with no proven source');
  insert.run('one', 2, 'first mailbox');
  insert.run('two', 2, 'second mailbox');
  insert.run('two', 2, 'second mailbox');
  const a = receiptPage('telegram', 'one', 0, 10, null);
  const b = receiptPage('telegram', 'two', 0, 10, null);
  expect(a.items.map(m => m.content)).toEqual(['first mailbox']);
  expect(b.items.map(m => m.content)).toEqual(['second mailbox']);
  expect(a.items[0].isMe).toBe(false);
  expect(receiptPage('telegram', 'one', a.nextCursor, 10, null, a.streamId).items).toEqual([]);
  expect(receiptPage('telegram', 'one', 999, 10, null, 'old-stream').items).toEqual(a.items);
});

it('enforces current source scope and reports separate page cursors even for empty filtered pages', () => {
  const db = getSqlite();
  const insert=db.prepare(`INSERT INTO slack_messages (account_id,channel_id,message_id,user_id,content,timestamp) VALUES ('workspace-user',?,?,'workspace-user',?,'2026-12-01T00:00:00Z')`);
  insert.run('C-hidden','1','group outside scope');
  insert.run('D-dm','2','hello');
  insert.run('D-dm','3','  ');
  db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('slack.syncChannels','[\"C-visible\"]')").run();
  const first=receiptPage('slack','workspace-user',0,1,null);
  expect(first.items).toEqual([]);
  expect(first.hasMore).toBe(true);
  const next=receiptPage('slack','workspace-user',first.nextCursor,1,null,first.streamId);
  expect(next.items.map(m=>[m.content,m.isMe])).toEqual([['hello',true]]);
  expect(next.hasMore).toBe(true);
  const last=receiptPage('slack','workspace-user',next.nextCursor,1,null,next.streamId);
  expect(last.items).toEqual([]);
  expect(last.nextCursor).toBeGreaterThan(next.nextCursor);
  expect(last.hasMore).toBe(false);
});
