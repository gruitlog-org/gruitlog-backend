-- A new brewery practises first: only then its register can be wiped, and once
-- it has started for real there is no way back (src/practice).
ALTER TABLE organizations ADD COLUMN practising INTEGER NOT NULL DEFAULT 0 CHECK (practising IN (0, 1));
ALTER TABLE organizations ADD COLUMN started_on TEXT;
ALTER TABLE organizations ADD COLUMN started_by TEXT;
ALTER TABLE organizations ADD COLUMN first_brew_no INTEGER NOT NULL DEFAULT 1;
-- Nobody had the choice before: a brewery that never filed anything still gets it.
UPDATE organizations SET practising = 1 WHERE demo_expires_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM ac4_returns r WHERE r.org_id = organizations.id AND r.status = 'filed')
  AND NOT EXISTS (SELECT 1 FROM declarations d WHERE d.org_id = organizations.id AND d.filed_on IS NOT NULL);
CREATE TRIGGER IF NOT EXISTS organizations_no_late_practice BEFORE UPDATE OF practising ON organizations WHEN NOT OLD.practising AND NEW.practising
BEGIN
  SELECT RAISE(ABORT, 'started_for_real');
END;

DROP TRIGGER movements_no_delete;
CREATE TRIGGER IF NOT EXISTS movements_no_delete BEFORE DELETE ON stock_movements WHEN (SELECT demo_expires_at IS NULL AND NOT practising FROM organizations WHERE id = OLD.org_id)
BEGIN
  SELECT RAISE(ABORT, 'ledger_append_only');
END;

DROP TRIGGER ac4_returns_no_delete;
CREATE TRIGGER IF NOT EXISTS ac4_returns_no_delete BEFORE DELETE ON ac4_returns WHEN OLD.status = 'filed' AND (SELECT demo_expires_at IS NULL AND NOT practising FROM organizations WHERE id = OLD.org_id)
BEGIN
  SELECT RAISE(ABORT, 'return_filed');
END;

DROP TRIGGER ac4_lines_no_delete;
CREATE TRIGGER IF NOT EXISTS ac4_lines_no_delete BEFORE DELETE ON ac4_lines WHEN (SELECT status FROM ac4_returns WHERE id = OLD.return_id) = 'filed' AND (SELECT demo_expires_at IS NULL AND NOT practising FROM organizations WHERE id = OLD.org_id)
BEGIN
  SELECT RAISE(ABORT, 'return_filed');
END;

DROP TRIGGER ac4_movements_no_delete;
CREATE TRIGGER IF NOT EXISTS ac4_movements_no_delete BEFORE DELETE ON ac4_movements WHEN (SELECT status FROM ac4_returns WHERE id = OLD.return_id) = 'filed' AND (SELECT demo_expires_at IS NULL AND NOT practising FROM organizations WHERE id = OLD.org_id)
BEGIN
  SELECT RAISE(ABORT, 'return_filed');
END;
