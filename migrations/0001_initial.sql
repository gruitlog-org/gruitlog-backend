-- Organisations and their people.

-- A brewery. An installation has one (ORG_CREATION=single).
CREATE TABLE IF NOT EXISTS organizations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- The language of its screens until someone picks their own.
  locale TEXT NOT NULL DEFAULT 'nl' CHECK (locale IN ('nl', 'fr', 'en')),
  -- For the header of the official forms.
  address TEXT,
  warehousekeeper_no TEXT, -- erkend entrepothouder nr
  warehouse_no TEXT,       -- belastingentrepot nr
  -- Which column of the finished-product card a release goes in.
  payment_mode TEXT NOT NULL DEFAULT 'immediate' CHECK (payment_mode IN ('immediate', 'periodic')),
  created_at TEXT NOT NULL,
  created_by_sub TEXT NOT NULL
);

-- Who may do what. Someone is (issuer, user_sub), never a sub alone; an
-- invitation is by e-mail address, until that person first signs in.
CREATE TABLE IF NOT EXISTS memberships (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  user_sub TEXT,
  issuer TEXT,
  invited_email TEXT NOT NULL, -- lower case
  role TEXT NOT NULL CHECK (role IN ('admin', 'brewer', 'viewer')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'active')),
  invited_at TEXT NOT NULL,
  accepted_at TEXT,
  CHECK (status = 'pending' OR (user_sub IS NOT NULL AND issuer IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memberships_org_email ON memberships(org_id, invited_email);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memberships_org_person ON memberships(org_id, issuer, user_sub) WHERE user_sub IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_memberships_person ON memberships(issuer, user_sub);
