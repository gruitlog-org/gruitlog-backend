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
CREATE TRIGGER IF NOT EXISTS ac4_returns_no_delete BEFORE DELETE ON ac4_returns WHEN OLD.status = 'filed'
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
CREATE TRIGGER IF NOT EXISTS ac4_lines_no_delete BEFORE DELETE ON ac4_lines WHEN (SELECT status FROM ac4_returns WHERE id = OLD.return_id) = 'filed'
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
CREATE TRIGGER IF NOT EXISTS ac4_movements_no_delete BEFORE DELETE ON ac4_movements WHEN (SELECT status FROM ac4_returns WHERE id = OLD.return_id) = 'filed'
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
