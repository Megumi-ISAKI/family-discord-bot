-- おたよりを #📣-お知らせ に投稿したかどうか（同じおたよりを二重に投稿しないため）
-- 実行: npx wrangler d1 execute family-discord-bot --remote --file=migrations/0008_otayori_announce.sql

ALTER TABLE otayori_files ADD COLUMN announced_message_id TEXT;
ALTER TABLE otayori_files ADD COLUMN announced_by TEXT;
