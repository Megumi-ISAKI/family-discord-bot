-- おたより↔カレンダー連携（Phase 7）
-- 実行: npx wrangler d1 execute family-discord-bot --remote --file=migrations/0007_otayori_events.sql

-- おたよりOCRで読み取った日付・予定の候補（1枚のおたよりに複数件あってよい）
CREATE TABLE IF NOT EXISTS otayori_events (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  attachment_id  TEXT NOT NULL,                  -- otayori_files.attachment_id
  event_date     TEXT NOT NULL,                  -- YYYY-MM-DD
  title          TEXT NOT NULL,                  -- 予定の短い見出し
  kind           TEXT NOT NULL                   -- 実施日 / 提出期限 / 雨天順延日 / その他
);
CREATE INDEX IF NOT EXISTS otayori_events_attachment ON otayori_events (attachment_id);
CREATE INDEX IF NOT EXISTS otayori_events_date ON otayori_events (event_date);
