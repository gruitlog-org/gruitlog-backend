-- gruitlog-backend's database (D1), as a fresh installation gets it. An
-- existing one gets migrations/ instead: a change is always both, plus its
-- line at the end of this file (test/installation.test.ts checks that).
-- What later phases add is drafted in the docs repo: design/schema.sql.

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
  -- Laid out as the migration that added it leaves it.
  , demo_expires_at TEXT, last_backup_at TEXT, practising INTEGER NOT NULL DEFAULT 0 CHECK (practising IN (0, 1)), started_on TEXT, started_by TEXT, first_brew_no INTEGER NOT NULL DEFAULT 1, copy_of TEXT);

-- demo_expires_at is only for a demo brewery, set when it is made (src/demo).
-- Such a brewery is the only one whose register can be deleted, so a real one
-- can never become a demo.
CREATE TRIGGER IF NOT EXISTS organizations_no_late_demo BEFORE UPDATE OF demo_expires_at ON organizations WHEN OLD.demo_expires_at IS NULL AND NEW.demo_expires_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'not_a_demo');
END;

-- A new brewery practises first (src/practice): only then its register can be
-- wiped. Once it has started for real there is no way back.
CREATE TRIGGER IF NOT EXISTS organizations_no_late_practice BEFORE UPDATE OF practising ON organizations WHEN NOT OLD.practising AND NEW.practising
BEGIN
  SELECT RAISE(ABORT, 'started_for_real');
END;

-- A copy of a brewery to try things out in, next to the real one
-- (src/practice/copy.ts): one at a time, and it never becomes a real one.
CREATE UNIQUE INDEX IF NOT EXISTS idx_organizations_copy ON organizations(copy_of);
CREATE TRIGGER IF NOT EXISTS organizations_copy_stays BEFORE UPDATE OF practising ON organizations WHEN OLD.copy_of IS NOT NULL AND NOT NEW.practising
BEGIN
  SELECT RAISE(ABORT, 'copy_stays');
END;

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

-- The register: what the brewery has, makes and sells.
--
-- Units are integers everywhere, never floats:
--   material quantities  grams (or pieces)   volumes  millilitres
--   finished products    units               degrees  hundredths (9.4 P = 940)
-- Dates: YYYY-MM-DD (local, Europe/Brussels). Times: ISO 8601, UTC.

-- --- Master data ---

CREATE TABLE IF NOT EXISTS partners (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  address TEXT,
  is_supplier INTEGER NOT NULL DEFAULT 0,
  is_customer INTEGER NOT NULL DEFAULT 0,
  excise_no TEXT,                   -- needed to ship under suspension
  contact TEXT,                     -- who to call in a recall
  archived_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_partners_name ON partners(org_id, name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('malt', 'hop', 'yeast', 'sugar', 'adjunct', 'additive', 'packaging', 'other')),
  unit TEXT NOT NULL CHECK (unit IN ('g', 'piece')), -- packaging material counts in pieces
  archived_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_materials_name ON materials(org_id, name COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS material_lots (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  material_id TEXT NOT NULL REFERENCES materials(id),
  supplier_id TEXT NOT NULL REFERENCES partners(id),
  supplier_lot TEXT,                -- as printed on the bag; null = unknown, which someone chose
  best_before TEXT,
  received_on TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_material_lots_material ON material_lots(org_id, material_id);

CREATE TABLE IF NOT EXISTS vessels (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  number TEXT NOT NULL,             -- as on the plan filed with customs
  kind TEXT NOT NULL CHECK (kind IN ('mash', 'kettle', 'collection', 'fermenter', 'bright', 'other')),
  capacity_ml INTEGER NOT NULL CHECK (capacity_ml > 0),
  room TEXT,
  archived_at TEXT,
  UNIQUE (org_id, number)
);

CREATE TABLE IF NOT EXISTS beers (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,               -- handelsbenaming
  archived_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_beers_name ON beers(org_id, name COLLATE NOCASE);

-- A recipe is never changed once brewed: a change is a new version.
CREATE TABLE IF NOT EXISTS recipe_versions (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  beer_id TEXT NOT NULL REFERENCES beers(id),
  version INTEGER NOT NULL,
  target_plato_c INTEGER NOT NULL,
  wort_yield_bp INTEGER,            -- rendement van het wort, 1/100 %
  created_at TEXT NOT NULL,
  UNIQUE (beer_id, version)
);
CREATE TABLE IF NOT EXISTS recipe_lines (
  recipe_id TEXT NOT NULL REFERENCES recipe_versions(id),
  position INTEGER NOT NULL,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  material_id TEXT NOT NULL REFERENCES materials(id),
  g_per_hl INTEGER NOT NULL CHECK (g_per_hl > 0), -- per hl finished beer, as on the base list
  PRIMARY KEY (recipe_id, position)
);

-- A packaging format: what a unit is.
CREATE TABLE IF NOT EXISTS formats (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  name TEXT NOT NULL,               -- 'Fles 33 cl', 'Fust 20 l'
  unit_ml INTEGER NOT NULL CHECK (unit_ml > 0),
  levy TEXT NOT NULL CHECK (levy IN ('single_use', 'reusable', 'none')),
  archived_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_formats_name ON formats(org_id, name COLLATE NOCASE);

-- --- Brewing ---

CREATE TABLE IF NOT EXISTS brews (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  number INTEGER NOT NULL,          -- brouwsel nr, without gaps per brewery
  recipe_id TEXT NOT NULL REFERENCES recipe_versions(id),
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'brewing', 'fermenting', 'done', 'cancelled')),
  mash_at TEXT NOT NULL,            -- planned until brewed; declaration column 2
  wort_at TEXT,                     -- column 3
  end_at TEXT,                      -- column 4
  wort_ml INTEGER,                  -- werkelijk volume van het wort
  wort_plato_c INTEGER,
  remarks TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, number)
);

CREATE TABLE IF NOT EXISTS brew_vessels (
  brew_id TEXT NOT NULL REFERENCES brews(id),
  vessel_id TEXT NOT NULL REFERENCES vessels(id),
  org_id TEXT NOT NULL REFERENCES organizations(id),
  purpose TEXT NOT NULL CHECK (purpose IN ('mash', 'collection', 'fermentation', 'conditioning')),
  PRIMARY KEY (brew_id, vessel_id, purpose)
);

CREATE TABLE IF NOT EXISTS brew_readings (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  brew_id TEXT NOT NULL REFERENCES brews(id),
  taken_at TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('plato', 'temperature', 'ph', 'volume', 'note')),
  value_c INTEGER,                  -- hundredths; ml for 'volume'
  note TEXT,
  recorded_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_brew_readings_brew ON brew_readings(brew_id, taken_at);

-- --- Finished beer ---

CREATE TABLE IF NOT EXISTS finished_lots (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  lot_no TEXT NOT NULL,             -- as printed on the label
  beer_id TEXT NOT NULL REFERENCES beers(id),
  format_id TEXT NOT NULL REFERENCES formats(id),
  -- Copied from the format: a later change of the format never changes a lot.
  unit_ml INTEGER NOT NULL CHECK (unit_ml > 0),
  levy TEXT NOT NULL CHECK (levy IN ('single_use', 'reusable', 'none')),
  plato_c INTEGER NOT NULL,         -- of the finished product, everything added included
  abv_c INTEGER NOT NULL,           -- hundredths of a % vol
  packaged_on TEXT NOT NULL,
  best_before TEXT,
  created_at TEXT NOT NULL,
  UNIQUE (org_id, lot_no, format_id)
);
-- A blend has several brews, a brew several lots.
CREATE TABLE IF NOT EXISTS lot_brews (
  lot_id TEXT NOT NULL REFERENCES finished_lots(id),
  brew_id TEXT NOT NULL REFERENCES brews(id),
  org_id TEXT NOT NULL REFERENCES organizations(id),
  volume_ml INTEGER NOT NULL CHECK (volume_ml > 0),
  PRIMARY KEY (lot_id, brew_id)
);
CREATE INDEX IF NOT EXISTS idx_lot_brews_brew ON lot_brews(brew_id);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  kind TEXT NOT NULL CHECK (kind IN ('delivery_note', 'invoice', 'ead', 'ac4', 'other')),
  number TEXT NOT NULL,             -- for an e-AD: its ARC
  dated_on TEXT NOT NULL
);

-- --- The ledger: every change of stock, and nothing else changes stock ---

CREATE TABLE IF NOT EXISTS stock_movements (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  seq INTEGER NOT NULL,             -- the order it was recorded in, per brewery
  kind TEXT NOT NULL CHECK (kind IN (
    'receipt', 'consumption',                                     -- material
    'packaging', 'release', 'dispatch_suspended', 'sale',         -- finished
    'loss', 'sample', 'destruction', 'count', 'reversal')),       -- both
  material_lot_id TEXT REFERENCES material_lots(id),
  finished_lot_id TEXT REFERENCES finished_lots(id),
  duty TEXT CHECK (duty IN ('suspended', 'paid')),                -- finished only
  quantity INTEGER NOT NULL CHECK (quantity <> 0),                -- signed: in > 0, out < 0
  occurred_on TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  recorded_by TEXT NOT NULL,        -- their name, as it was then
  -- Movements made together, e.g. a release's two legs.
  request_id TEXT NOT NULL,         -- from the screen: a retry records nothing twice
  leg INTEGER NOT NULL DEFAULT 0,
  brew_id TEXT REFERENCES brews(id),              -- consumption in the brewhouse
  into_lot_id TEXT REFERENCES finished_lots(id),  -- consumption at packaging (sugar, bottles)
  partner_id TEXT REFERENCES partners(id),
  document_id TEXT REFERENCES documents(id),
  reason TEXT,
  reverses_id TEXT UNIQUE REFERENCES stock_movements(id),
  UNIQUE (org_id, seq),
  UNIQUE (org_id, request_id, leg),
  CHECK ((material_lot_id IS NULL) <> (finished_lot_id IS NULL)),
  CHECK ((finished_lot_id IS NULL) = (duty IS NULL)),
  CHECK (kind NOT IN ('receipt', 'consumption') OR material_lot_id IS NOT NULL),
  CHECK (kind NOT IN ('packaging', 'release', 'dispatch_suspended', 'sale') OR finished_lot_id IS NOT NULL),
  CHECK (kind <> 'consumption' OR (brew_id IS NULL) <> (into_lot_id IS NULL)),
  CHECK (kind <> 'dispatch_suspended' OR (partner_id IS NOT NULL AND document_id IS NOT NULL AND duty = 'suspended')),
  CHECK (kind <> 'sale' OR duty = 'paid'),
  CHECK (kind <> 'packaging' OR (duty = 'suspended' AND quantity > 0)),
  CHECK (kind <> 'receipt' OR quantity > 0),
  CHECK (kind NOT IN ('consumption', 'dispatch_suspended', 'sale', 'loss', 'sample', 'destruction') OR quantity < 0),
  CHECK (kind NOT IN ('loss', 'sample', 'destruction', 'count', 'reversal') OR reason IS NOT NULL),
  CHECK ((kind = 'reversal') = (reverses_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_movements_material ON stock_movements(material_lot_id);
CREATE INDEX IF NOT EXISTS idx_movements_finished ON stock_movements(finished_lot_id, duty);
CREATE INDEX IF NOT EXISTS idx_movements_brew ON stock_movements(brew_id);
CREATE INDEX IF NOT EXISTS idx_movements_into_lot ON stock_movements(into_lot_id);
CREATE INDEX IF NOT EXISTS idx_movements_day ON stock_movements(org_id, occurred_on);

-- Never changed, never deleted (a demo or practising brewery excepted).
CREATE TRIGGER IF NOT EXISTS movements_no_update BEFORE UPDATE ON stock_movements
BEGIN
  SELECT RAISE(ABORT, 'ledger_append_only');
END;
CREATE TRIGGER IF NOT EXISTS movements_no_delete BEFORE DELETE ON stock_movements WHEN (SELECT demo_expires_at IS NULL AND NOT practising FROM organizations WHERE id = OLD.org_id)
BEGIN
  SELECT RAISE(ABORT, 'ledger_append_only');
END;

-- Two people can take the last keg at once: only the database can refuse that.
CREATE TRIGGER IF NOT EXISTS movements_no_negative_material BEFORE INSERT ON stock_movements
WHEN NEW.material_lot_id IS NOT NULL AND NEW.quantity < 0
BEGIN
  SELECT RAISE(ABORT, 'stock_too_low')
  WHERE (SELECT COALESCE(SUM(quantity), 0) FROM stock_movements WHERE material_lot_id = NEW.material_lot_id) + NEW.quantity < 0;
END;
CREATE TRIGGER IF NOT EXISTS movements_no_negative_finished BEFORE INSERT ON stock_movements
WHEN NEW.finished_lot_id IS NOT NULL AND NEW.quantity < 0
BEGIN
  SELECT RAISE(ABORT, 'stock_too_low')
  WHERE (SELECT COALESCE(SUM(quantity), 0) FROM stock_movements WHERE finished_lot_id = NEW.finished_lot_id AND duty = NEW.duty) + NEW.quantity < 0;
END;

-- A reversal is the exact opposite of what it reverses, and is itself final.
CREATE TRIGGER IF NOT EXISTS movements_reversal_matches BEFORE INSERT ON stock_movements
WHEN NEW.kind = 'reversal'
BEGIN
  SELECT RAISE(ABORT, 'reversal_mismatch')
  WHERE NOT EXISTS (
    SELECT 1 FROM stock_movements m
    WHERE m.id = NEW.reverses_id AND m.org_id = NEW.org_id AND m.kind <> 'reversal'
      AND m.quantity = -NEW.quantity
      AND m.material_lot_id IS NEW.material_lot_id
      AND m.finished_lot_id IS NEW.finished_lot_id
      AND m.duty IS NEW.duty);
END;

-- Reports: the weekly excise return (AC4) and the brewing declaration, each
-- kept as it was made.

CREATE TABLE IF NOT EXISTS ac4_returns (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  week_from TEXT NOT NULL,          -- Monday
  week_to TEXT NOT NULL,            -- Sunday
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'filed')),
  rules_version TEXT NOT NULL,      -- which excise rules calculated it
  rules_snapshot TEXT NOT NULL,     -- the rates used, as JSON
  total_cents INTEGER NOT NULL,
  reference TEXT,                   -- customs' own number
  filed_on TEXT,
  filed_by TEXT,
  created_at TEXT NOT NULL,
  CHECK (status <> 'filed' OR (reference IS NOT NULL AND filed_on IS NOT NULL AND filed_by IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_ac4_returns_org ON ac4_returns(org_id, week_from);

-- One line per product: a beer in a format, with its degrees.
CREATE TABLE IF NOT EXISTS ac4_lines (
  return_id TEXT NOT NULL REFERENCES ac4_returns(id),
  position INTEGER NOT NULL,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  product TEXT NOT NULL,            -- beer and format, as they were called then
  units INTEGER NOT NULL,
  plato_c INTEGER NOT NULL,
  band INTEGER NOT NULL,
  levy TEXT NOT NULL,
  litres INTEGER NOT NULL,
  hl_plato INTEGER NOT NULL,
  excise_cents INTEGER NOT NULL,
  special_cents INTEGER NOT NULL,
  levy_cents INTEGER NOT NULL,
  PRIMARY KEY (return_id, position)
);

-- A release is declared once.
CREATE TABLE IF NOT EXISTS ac4_movements (
  movement_id TEXT PRIMARY KEY REFERENCES stock_movements(id),
  return_id TEXT NOT NULL REFERENCES ac4_returns(id),
  org_id TEXT NOT NULL REFERENCES organizations(id)
);
CREATE INDEX IF NOT EXISTS idx_ac4_movements_return ON ac4_movements(return_id);

-- A filed return stays as it was filed.
CREATE TRIGGER IF NOT EXISTS ac4_returns_no_update BEFORE UPDATE ON ac4_returns WHEN OLD.status = 'filed'
BEGIN
  SELECT RAISE(ABORT, 'return_filed');
END;
CREATE TRIGGER IF NOT EXISTS ac4_returns_no_delete BEFORE DELETE ON ac4_returns WHEN OLD.status = 'filed' AND (SELECT demo_expires_at IS NULL AND NOT practising FROM organizations WHERE id = OLD.org_id)
BEGIN
  SELECT RAISE(ABORT, 'return_filed');
END;
CREATE TRIGGER IF NOT EXISTS ac4_lines_no_insert BEFORE INSERT ON ac4_lines WHEN (SELECT status FROM ac4_returns WHERE id = NEW.return_id) = 'filed'
BEGIN
  SELECT RAISE(ABORT, 'return_filed');
END;
CREATE TRIGGER IF NOT EXISTS ac4_lines_no_update BEFORE UPDATE ON ac4_lines WHEN (SELECT status FROM ac4_returns WHERE id = OLD.return_id) = 'filed'
BEGIN
  SELECT RAISE(ABORT, 'return_filed');
END;
CREATE TRIGGER IF NOT EXISTS ac4_lines_no_delete BEFORE DELETE ON ac4_lines WHEN (SELECT status FROM ac4_returns WHERE id = OLD.return_id) = 'filed' AND (SELECT demo_expires_at IS NULL AND NOT practising FROM organizations WHERE id = OLD.org_id)
BEGIN
  SELECT RAISE(ABORT, 'return_filed');
END;
CREATE TRIGGER IF NOT EXISTS ac4_movements_no_insert BEFORE INSERT ON ac4_movements WHEN (SELECT status FROM ac4_returns WHERE id = NEW.return_id) = 'filed'
BEGIN
  SELECT RAISE(ABORT, 'return_filed');
END;
CREATE TRIGGER IF NOT EXISTS ac4_movements_no_update BEFORE UPDATE ON ac4_movements WHEN (SELECT status FROM ac4_returns WHERE id = OLD.return_id) = 'filed'
BEGIN
  SELECT RAISE(ABORT, 'return_filed');
END;
CREATE TRIGGER IF NOT EXISTS ac4_movements_no_delete BEFORE DELETE ON ac4_movements WHEN (SELECT status FROM ac4_returns WHERE id = OLD.return_id) = 'filed' AND (SELECT demo_expires_at IS NULL AND NOT practising FROM organizations WHERE id = OLD.org_id)
BEGIN
  SELECT RAISE(ABORT, 'return_filed');
END;

-- The brewing declaration: the snapshot is what was printed or sent.
CREATE TABLE IF NOT EXISTS declarations (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(id),
  number INTEGER NOT NULL,          -- without gaps per brewery
  made_on TEXT NOT NULL,
  made_by TEXT NOT NULL,
  filed_on TEXT,
  snapshot TEXT NOT NULL,           -- JSON
  created_at TEXT NOT NULL,
  UNIQUE (org_id, number)
);
CREATE TABLE IF NOT EXISTS declaration_brews (
  brew_id TEXT PRIMARY KEY REFERENCES brews(id), -- a brew is declared once
  declaration_id TEXT NOT NULL REFERENCES declarations(id),
  org_id TEXT NOT NULL REFERENCES organizations(id)
);
CREATE INDEX IF NOT EXISTS idx_declaration_brews ON declaration_brews(declaration_id);

-- Which excise rate the brewery uses in a year: the reduced ones are for small
-- independent breweries, by yearly production. Someone confirms it; it is
-- never worked out from what happens to be recorded here.
CREATE TABLE IF NOT EXISTS yearly_rates (
  org_id TEXT NOT NULL REFERENCES organizations(id),
  year INTEGER NOT NULL,
  bracket TEXT NOT NULL,            -- of the excise rules (src/excise/rules.ts); 'normal' = not reduced
  confirmed_by TEXT NOT NULL,
  confirmed_at TEXT NOT NULL,
  PRIMARY KEY (org_id, year)
);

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

-- Who gets the same by mail (src/notify).
CREATE TABLE IF NOT EXISTS mail_reminders (
  org_id TEXT NOT NULL REFERENCES organizations(id),
  issuer TEXT NOT NULL,             -- whose: the address is the membership's
  user_sub TEXT NOT NULL,
  locale TEXT NOT NULL,
  created_at TEXT NOT NULL,
  notified_on TEXT,                 -- the last day it was looked at
  PRIMARY KEY (org_id, issuer, user_sub)
);

-- wrangler's own bookkeeping of applied migrations.
CREATE TABLE IF NOT EXISTS d1_migrations(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0001_initial.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0002_register.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0003_reports.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0004_yearly_rate.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0005_demo.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0006_backup.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0007_push_devices.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0008_practice.sql');
INSERT OR IGNORE INTO d1_migrations (name) VALUES ('0009_mail_and_copy.sql');
