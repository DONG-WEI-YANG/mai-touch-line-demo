-- S1 consent ledger: versioned legal documents and an append-only consent record.
CREATE TABLE IF NOT EXISTS legal_documents (
  doc_key TEXT NOT NULL CHECK (doc_key IN ('privacy_notice', 'service_terms', 'child_guardian')),
  version TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  effective_at INTEGER NOT NULL,
  PRIMARY KEY (doc_key, version)
);

CREATE TABLE IF NOT EXISTS consent_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  doc_key TEXT NOT NULL,
  version TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('accept', 'withdraw')),
  acted_by INTEGER NOT NULL REFERENCES users(id),
  channel TEXT NOT NULL CHECK (channel IN ('web', 'line', 'admin')),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_consent_records_user_doc
  ON consent_records(user_id, doc_key, id);

ALTER TABLE household_invites ADD COLUMN guardian_consent_version TEXT;
