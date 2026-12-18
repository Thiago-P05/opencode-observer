// One file, one connection: the activity metrics and the knowledge catalog share
// the same SQLite database so a review, its history entry and the queue state are
// written atomically.
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  key TEXT PRIMARY KEY,
  session TEXT NOT NULL,
  kind TEXT NOT NULL,
  time INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS by_session ON events(session);
CREATE VIEW IF NOT EXISTS activity AS SELECT session AS id,
  sum(kind='prompt') AS messages, sum(kind!='prompt') AS tools,
  sum(kind='error') AS errors, max(time) AS updatedAt FROM events GROUP BY session;
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  present INTEGER NOT NULL DEFAULT 1,
  seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  agent TEXT NOT NULL,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  versions INTEGER NOT NULL DEFAULT 1,
  present INTEGER NOT NULL DEFAULT 1,
  editable INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent, path)
);
CREATE TABLE IF NOT EXISTS history (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  path TEXT NOT NULL,
  author TEXT NOT NULL,
  kind TEXT NOT NULL,
  before TEXT NOT NULL,
  after TEXT NOT NULL,
  hash_before TEXT,
  hash_after TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS history_created ON history(created_at DESC);
CREATE INDEX IF NOT EXISTS history_agent ON history(agent, created_at DESC);
CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  session TEXT NOT NULL,
  trigger_kind TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT 'MEMORY.md',
  before TEXT,
  after TEXT,
  signature TEXT,
  hash_before TEXT,
  hash_after TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reviews_queue ON reviews(status, next_at, created_at);
CREATE INDEX IF NOT EXISTS reviews_session ON reviews(session, created_at DESC);
CREATE TABLE IF NOT EXISTS seen (
  session TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  messages INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audits (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  conversations INTEGER NOT NULL DEFAULT 0,
  turns INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audits_created ON audits(created_at DESC);
CREATE INDEX IF NOT EXISTS audits_agent ON audits(agent, created_at DESC);
CREATE TABLE IF NOT EXISTS findings (
  id TEXT PRIMARY KEY,
  audit TEXT NOT NULL,
  agent TEXT NOT NULL,
  session TEXT NOT NULL,
  seq INTEGER,
  severity TEXT NOT NULL,
  rule TEXT NOT NULL,
  evidence TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS findings_audit ON findings(audit);
`
