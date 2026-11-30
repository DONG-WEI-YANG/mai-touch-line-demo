-- S1 household foundation: communities, households, members, invites, preferences.
CREATE TABLE IF NOT EXISTS communities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS households (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  community_id INTEGER NOT NULL REFERENCES communities(id),
  unit_id INTEGER,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (community_id, unit_id)
);

CREATE TABLE IF NOT EXISTS household_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  household_id INTEGER NOT NULL REFERENCES households(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  member_role TEXT NOT NULL CHECK (member_role IN ('manager', 'member', 'child')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at TEXT,
  revoked_by INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_household_members_one_active
  ON household_members(user_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_household_members_household
  ON household_members(household_id);

CREATE TABLE IF NOT EXISTS household_invites (
  code TEXT PRIMARY KEY,
  household_id INTEGER NOT NULL REFERENCES households(id),
  member_role TEXT NOT NULL,
  created_by INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_by INTEGER,
  used_at TEXT
);

CREATE TABLE IF NOT EXISTS member_preferences (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  share_records_with_household INTEGER NOT NULL DEFAULT 0,
  receive_household_push INTEGER NOT NULL DEFAULT 1,
  quiet_start TEXT,
  quiet_end TEXT,
  kid_mode INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
