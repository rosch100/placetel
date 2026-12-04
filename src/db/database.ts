import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS google_contacts_cache (
  e164 TEXT PRIMARY KEY,
  resource_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  company_stem TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_google_contacts_resource
  ON google_contacts_cache (resource_name);

CREATE INDEX IF NOT EXISTS idx_google_contacts_stem
  ON google_contacts_cache (company_stem)
  WHERE company_stem IS NOT NULL;

CREATE TABLE IF NOT EXISTS number_overrides (
  e164 TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('whitelisted_manual', 'whitelisted_temp', 'blacklisted')),
  source TEXT NOT NULL,
  note TEXT,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spam_reputation_cache (
  e164 TEXT PRIMARY KEY,
  votes INTEGER NOT NULL,
  votes_wildcard INTEGER NOT NULL,
  rating TEXT,
  whitelisted INTEGER NOT NULL DEFAULT 0,
  blacklisted INTEGER NOT NULL DEFAULT 0,
  raw_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS call_events (
  call_id TEXT PRIMARY KEY,
  from_raw TEXT NOT NULL,
  from_e164 TEXT,
  block100_prefix TEXT,
  to_number TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  spam_score INTEGER,
  score_breakdown_json TEXT,
  decision TEXT NOT NULL CHECK (decision IN ('allow_whitelist', 'allow_score', 'allow_non_pilot', 'allow_internal', 'voicemail_spam', 'voicemail_blacklist', 'outbound')),
  hangup_type TEXT,
  duration_sec INTEGER,
  voicemail_url TEXT,
  voicemail_path TEXT,
  voicemail_mime TEXT,
  has_voicemail_message INTEGER NOT NULL DEFAULT 0,
  slack_channel TEXT,
  slack_ts TEXT,
  notified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_call_events_from_created
  ON call_events (from_e164, created_at);

CREATE INDEX IF NOT EXISTS idx_call_events_block100_created
  ON call_events (block100_prefix, created_at)
  WHERE block100_prefix IS NOT NULL;

CREATE TABLE IF NOT EXISTS approval_actions (
  token_hash TEXT PRIMARY KEY,
  call_id TEXT NOT NULL,
  e164 TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('approve_permanent', 'approve_7d', 'block_spam')),
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  consumed_via TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (call_id) REFERENCES call_events (call_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_approval_actions_call
  ON approval_actions (call_id);

CREATE TABLE IF NOT EXISTS fritz_phonebook_links (
  e164 TEXT PRIMARY KEY,
  phonebook_id INTEGER NOT NULL,
  entry_uid TEXT,
  list_kind TEXT NOT NULL CHECK (list_kind IN ('blocklist', 'whitelist')),
  sync_state TEXT NOT NULL CHECK (sync_state IN ('synced', 'pending_add', 'pending_delete')),
  display_name TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fritz_pb_links_pending
  ON fritz_phonebook_links (sync_state)
  WHERE sync_state != 'synced';

CREATE TABLE IF NOT EXISTS processed_fritz_tam_messages (
  tam_index INTEGER NOT NULL,
  message_index INTEGER NOT NULL,
  call_id TEXT NOT NULL,
  processed_at TEXT NOT NULL,
  PRIMARY KEY (tam_index, message_index)
);

CREATE TABLE IF NOT EXISTS voicemail_download_tokens (
  token_hash TEXT PRIMARY KEY,
  call_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (call_id) REFERENCES call_events (call_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_voicemail_tokens_expires
  ON voicemail_download_tokens (expires_at);

CREATE TABLE IF NOT EXISTS sync_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

interface ColumnInfoRow {
  readonly name: string;
}

function ensureCallEventColumns(db: Database.Database): void {
  const columns = db.prepare<[], ColumnInfoRow>("PRAGMA table_info(call_events)").all();
  const names = new Set(columns.map((c) => c.name));

  if (!names.has("voicemail_path")) {
    db.exec("ALTER TABLE call_events ADD COLUMN voicemail_path TEXT");
  }
  if (!names.has("voicemail_mime")) {
    db.exec("ALTER TABLE call_events ADD COLUMN voicemail_mime TEXT");
  }
  if (!names.has("has_voicemail_message")) {
    db.exec("ALTER TABLE call_events ADD COLUMN has_voicemail_message INTEGER NOT NULL DEFAULT 0");
  }
}

export function openDatabase(sqlitePath: string): Database.Database {
  if (sqlitePath !== ":memory:") {
    const dir = path.dirname(sqlitePath);
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new Database(sqlitePath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  db.exec(SCHEMA_SQL);
  ensureCallEventColumns(db);
  return db;
}
