-- What is due by mail, and a copy of a brewery to practise in.
ALTER TABLE organizations ADD COLUMN copy_of TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_organizations_copy ON organizations(copy_of);
CREATE TRIGGER IF NOT EXISTS organizations_copy_stays BEFORE UPDATE OF practising ON organizations WHEN OLD.copy_of IS NOT NULL AND NOT NEW.practising
BEGIN
  SELECT RAISE(ABORT, 'copy_stays');
END;
CREATE TABLE IF NOT EXISTS mail_reminders (
  org_id TEXT NOT NULL REFERENCES organizations(id),
  issuer TEXT NOT NULL,             -- whose: the address is the membership's
  user_sub TEXT NOT NULL,
  locale TEXT NOT NULL,
  created_at TEXT NOT NULL,
  notified_on TEXT,                 -- the last day it was looked at
  PRIMARY KEY (org_id, issuer, user_sub)
);
