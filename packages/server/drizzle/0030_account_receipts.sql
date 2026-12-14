-- Attach the provider login at the time the adapter receives a message. Old,
-- unattributed Slack/Telegram/Discord rows deliberately stay out of this stream.
ALTER TABLE telegram_messages ADD COLUMN account_id TEXT;
--> statement-breakpoint
ALTER TABLE slack_messages ADD COLUMN account_id TEXT;
--> statement-breakpoint
ALTER TABLE discord_messages ADD COLUMN account_id TEXT;
--> statement-breakpoint
CREATE TABLE account_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    account_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    sender_id TEXT,
    content TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    guild_id TEXT,
    chat_type TEXT,
    UNIQUE(source, account_id, chat_id, message_id)
);
--> statement-breakpoint
CREATE INDEX account_receipts_cursor ON account_receipts(source,account_id,id);
--> statement-breakpoint
-- The legacy tables dedup across accounts. Record an observed source *before*
-- that dedup, in the same SQLite statement: two accounts can receive the same
-- thread ID and native message ID without overwriting each other's receipt.
CREATE TRIGGER capture_telegram_receipt BEFORE INSERT ON telegram_messages
WHEN NEW.account_id IS NOT NULL AND NEW.account_id != '' AND NEW.content IS NOT NULL
BEGIN
    INSERT INTO account_receipts(source,account_id,chat_id,message_id,sender,sender_id,content,timestamp,chat_type)
    VALUES('telegram',NEW.account_id,CAST(NEW.chat_id AS TEXT),CAST(NEW.message_id AS TEXT),
        COALESCE(NEW.sender_name,CAST(NEW.sender_id AS TEXT),''),CAST(NEW.sender_id AS TEXT),NEW.content,NEW.timestamp,NEW.chat_type)
    ON CONFLICT(source,account_id,chat_id,message_id) DO NOTHING;
END;
--> statement-breakpoint
CREATE TRIGGER capture_slack_receipt BEFORE INSERT ON slack_messages
WHEN NEW.account_id IS NOT NULL AND NEW.account_id != '' AND NEW.content IS NOT NULL
BEGIN
    INSERT INTO account_receipts(source,account_id,chat_id,message_id,sender,sender_id,content,timestamp)
    VALUES('slack',NEW.account_id,NEW.channel_id,NEW.message_id,COALESCE(NEW.user_name,NEW.user_id,''),NEW.user_id,NEW.content,NEW.timestamp)
    ON CONFLICT(source,account_id,chat_id,message_id) DO NOTHING;
END;
--> statement-breakpoint
CREATE TRIGGER capture_discord_receipt BEFORE INSERT ON discord_messages
WHEN NEW.account_id IS NOT NULL AND NEW.account_id != '' AND NEW.content IS NOT NULL
BEGIN
    INSERT INTO account_receipts(source,account_id,chat_id,message_id,sender,sender_id,content,timestamp,guild_id)
    VALUES('discord',NEW.account_id,NEW.channel_id,NEW.message_id,COALESCE(NEW.author_name,NEW.author_id,''),NEW.author_id,NEW.content,NEW.timestamp,NEW.guild_id)
    ON CONFLICT(source,account_id,chat_id,message_id) DO NOTHING;
END;
--> statement-breakpoint
INSERT INTO settings(key,value) VALUES ('receiptStreamId',lower(hex(randomblob(16))))
ON CONFLICT(key) DO NOTHING;
