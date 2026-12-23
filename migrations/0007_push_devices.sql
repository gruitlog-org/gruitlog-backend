-- A phone or computer that wants to hear what is due (src/notify). Not part of
-- the register, and not in a backup.
CREATE TABLE IF NOT EXISTS push_devices (
  org_id TEXT NOT NULL REFERENCES organizations(id),
  endpoint TEXT NOT NULL,           -- the address its browser's maker gave it
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  issuer TEXT NOT NULL,             -- whose it is: no longer a member, no more messages
  user_sub TEXT NOT NULL,
  locale TEXT NOT NULL,
  created_at TEXT NOT NULL,
  notified_on TEXT,                 -- the last day it was looked at
  PRIMARY KEY (org_id, endpoint)
);
