-- A demo brewery (the public demo installation only): example data that is
-- deleted after some hours. The register refuses every delete; that now has
-- one exception, for a brewery that was made as a demo, and a real one can
-- never become a demo.
ALTER TABLE organizations ADD COLUMN demo_expires_at TEXT;
CREATE TRIGGER IF NOT EXISTS organizations_no_late_demo BEFORE UPDATE OF demo_expires_at ON organizations WHEN OLD.demo_expires_at IS NULL AND NEW.demo_expires_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'not_a_demo');
END;

DROP TRIGGER movements_no_delete;
CREATE TRIGGER IF NOT EXISTS movements_no_delete BEFORE DELETE ON stock_movements WHEN (SELECT demo_expires_at FROM organizations WHERE id = OLD.org_id) IS NULL
BEGIN
  SELECT RAISE(ABORT, 'ledger_append_only');
END;

DROP TRIGGER ac4_returns_no_delete;
CREATE TRIGGER IF NOT EXISTS ac4_returns_no_delete BEFORE DELETE ON ac4_returns WHEN OLD.status = 'filed' AND (SELECT demo_expires_at FROM organizations WHERE id = OLD.org_id) IS NULL
BEGIN
  SELECT RAISE(ABORT, 'return_filed');
END;

DROP TRIGGER ac4_lines_no_delete;
CREATE TRIGGER IF NOT EXISTS ac4_lines_no_delete BEFORE DELETE ON ac4_lines WHEN (SELECT status FROM ac4_returns WHERE id = OLD.return_id) = 'filed' AND (SELECT demo_expires_at FROM organizations WHERE id = OLD.org_id) IS NULL
BEGIN
  SELECT RAISE(ABORT, 'return_filed');
END;

DROP TRIGGER ac4_movements_no_delete;
CREATE TRIGGER IF NOT EXISTS ac4_movements_no_delete BEFORE DELETE ON ac4_movements WHEN (SELECT status FROM ac4_returns WHERE id = OLD.return_id) = 'filed' AND (SELECT demo_expires_at FROM organizations WHERE id = OLD.org_id) IS NULL
BEGIN
  SELECT RAISE(ABORT, 'return_filed');
END;
