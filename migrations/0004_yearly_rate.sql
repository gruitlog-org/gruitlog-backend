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
