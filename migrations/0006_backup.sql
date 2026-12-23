-- Backups: when the last one was made, for the reminder; and putting one back.
ALTER TABLE organizations ADD COLUMN last_backup_at TEXT;
-- A backup being put back, set aside piece by piece until it is complete
-- (src/backup). Then it moves to the real tables in one go, or not at all.
CREATE TABLE IF NOT EXISTS restore_rows (
  org_id TEXT NOT NULL REFERENCES organizations(id),
  position INTEGER NOT NULL,
  table_name TEXT NOT NULL,
  rows TEXT NOT NULL,               -- JSON: a list of rows
  fine INTEGER NOT NULL DEFAULT 1 CHECK (fine = 1), -- 0 stops the whole restore
  PRIMARY KEY (org_id, position)
);
