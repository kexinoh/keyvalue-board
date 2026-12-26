CREATE TABLE IF NOT EXISTS messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  msg_id TEXT NOT NULL UNIQUE,
  id TEXT NOT NULL,
  content TEXT NOT NULL,
  author TEXT,
  meta TEXT,
  created_at INTEGER NOT NULL,
  recalled_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_messages_id_order
  ON messages (id, created_at DESC, seq DESC);

CREATE INDEX IF NOT EXISTS idx_messages_order
  ON messages (created_at DESC, seq DESC);

CREATE INDEX IF NOT EXISTS idx_messages_author_order
  ON messages (author, created_at DESC, seq DESC);

CREATE INDEX IF NOT EXISTS idx_messages_active_id_order
  ON messages (id, created_at DESC, seq DESC)
  WHERE recalled_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_messages_active_order
  ON messages (created_at DESC, seq DESC)
  WHERE recalled_at IS NULL;

CREATE TABLE IF NOT EXISTS subkeys (
  key_id TEXT PRIMARY KEY,
  prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_preview TEXT NOT NULL,
  label TEXT,
  parent_key_id TEXT,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_subkeys_prefix
  ON subkeys (prefix, created_at DESC);
