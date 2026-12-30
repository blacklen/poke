CREATE TABLE games (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL,
  message_ts TEXT,                        -- the Slack message showing the game
  data TEXT NOT NULL,                     -- JSON, see GameData in src/games-db.ts
  version INTEGER NOT NULL DEFAULT 1,     -- goes up with every change, so nobody saves over someone else
  status TEXT NOT NULL DEFAULT 'playing', -- playing | finished | cancelled
  started_by TEXT NOT NULL,
  started_at INTEGER NOT NULL,            -- ms
  finished_at INTEGER                     -- ms
);

-- One running game per channel, even if two people start at the same moment
CREATE UNIQUE INDEX one_game_per_channel ON games (channel_id) WHERE status = 'playing';
CREATE INDEX games_finished ON games (status, finished_at);
