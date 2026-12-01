-- The Long Game: additive multi-user foundation.
-- This migration is intentionally separate from the live database.
-- It creates new per-user tables and does not alter or delete the existing
-- single-athlete garmin_activities / garmin_sync_state tables.
--
-- Apply only after the Worker authentication and migration code has been
-- reviewed and tested against a staging D1 database.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  disabled_at TEXT
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user
  ON auth_sessions(user_id, expires_at);

-- One JSON document per athlete for the current app state (profile, plan,
-- check-ins, gym logs, fuel planner, adaptive settings, etc.). The Worker
-- must always scope reads and writes by the authenticated user_id.
CREATE TABLE IF NOT EXISTS athlete_state (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  state_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Race goals are stored separately so race-calendar recovery can be verified
-- without rewriting the rest of the athlete state document.
CREATE TABLE IF NOT EXISTS athlete_race_goals (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  races_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Garmin API credentials are encrypted by the Worker before storage.
-- Never return encrypted credentials or decrypted keys to the browser.
CREATE TABLE IF NOT EXISTS garmin_connections (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  api_key_ciphertext TEXT NOT NULL,
  connected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Intervals.icu keys must also be held server-side and encrypted. The Worker
-- should proxy requests so the API key is never embedded in browser requests.
CREATE TABLE IF NOT EXISTS intervals_connections (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  api_key_ciphertext TEXT NOT NULL,
  athlete_id TEXT,
  connected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS athlete_garmin_activities (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  activity_id TEXT NOT NULL,
  activity_name TEXT,
  activity_type TEXT,
  start_date TEXT,
  distance REAL,
  duration REAL,
  elevation_gain REAL,
  average_hr REAL,
  max_hr REAL,
  average_speed REAL,
  average_cadence REAL,
  max_cadence REAL,
  calories REAL,
  imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, activity_id)
);
CREATE INDEX IF NOT EXISTS idx_athlete_garmin_activities_date
  ON athlete_garmin_activities(user_id, start_date DESC);

CREATE TABLE IF NOT EXISTS athlete_garmin_sync_state (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_sync_at TEXT,
  activity_count INTEGER
);
