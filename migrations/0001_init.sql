-- Sentinel v1 schema (spec/HANDOFF.md §3). Additive only in v1.

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id INTEGER UNIQUE NOT NULL,
  github_login TEXT,
  github_installation_id INTEGER,
  quiet INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS repos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner TEXT NOT NULL,
  name TEXT NOT NULL,
  installation_id INTEGER,
  default_branch TEXT NOT NULL DEFAULT 'main',
  UNIQUE(owner, name)
);

CREATE TABLE IF NOT EXISTS watchlist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  branch TEXT,
  mode TEXT NOT NULL DEFAULT 'push' CHECK (mode IN ('push', 'pr', 'daily')),
  paths TEXT,
  UNIQUE(user_id, repo_id, branch)
);

CREATE TABLE IF NOT EXISTS scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  user_id INTEGER REFERENCES users(id),
  sha TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  report_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS prs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  number INTEGER NOT NULL,
  head_sha TEXT,
  base_sha TEXT,
  state TEXT NOT NULL DEFAULT 'open',
  UNIQUE(repo_id, number)
);

CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  type TEXT NOT NULL,
  config_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS mocks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  name TEXT NOT NULL,
  body_json TEXT NOT NULL,
  expires_at TEXT,
  UNIQUE(repo_id, name)
);

CREATE INDEX IF NOT EXISTS idx_scans_repo_created ON scans(repo_id, created_at);
CREATE INDEX IF NOT EXISTS idx_watchlist_user ON watchlist(user_id);
CREATE INDEX IF NOT EXISTS idx_scans_status ON scans(status);
