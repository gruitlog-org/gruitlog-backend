// What a backup holds: every table of the register, in an order in which a
// row only points at what came before it. test/backup.test.ts checks this
// list against the database, so a new table or column cannot be forgotten.
//
// Left out: org_id (a restore gives the rows to another brewery) and who has
// access (memberships): that is about this installation, not the register.
interface Table {
  name: string;
  // Whole numbers; every other column is text.
  integers: string[];
  texts: string[];
  // Columns that hold the id of a row in another table.
  refs?: Record<string, string>;
  // Rows per page: fewer where a row holds a whole document.
  page?: number;
}

const list = (columns: string) => columns.split(' ').filter(Boolean);
const table = (name: string, texts: string, integers = '', refs: Record<string, string> = {}, page = 500): Required<Table> & { columns: string[] } => ({ name, texts: list(texts), integers: list(integers), refs, page, columns: [...list(texts), ...list(integers)] });

export const TABLES = [
  table('partners', 'id name address excise_no contact archived_at', 'is_supplier is_customer'),
  table('materials', 'id name kind unit archived_at'),
  table('vessels', 'id number kind room archived_at', 'capacity_ml'),
  table('beers', 'id name archived_at'),
  table('formats', 'id name levy archived_at', 'unit_ml'),
  table('recipe_versions', 'id beer_id created_at', 'version target_plato_c wort_yield_bp', { beer_id: 'beers' }),
  table('recipe_lines', 'recipe_id material_id', 'position g_per_hl', { recipe_id: 'recipe_versions', material_id: 'materials' }),
  table('material_lots', 'id material_id supplier_id supplier_lot best_before received_on created_at', '', { material_id: 'materials', supplier_id: 'partners' }),
  table('brews', 'id recipe_id status mash_at wort_at end_at remarks created_at', 'number wort_ml wort_plato_c', { recipe_id: 'recipe_versions' }),
  table('brew_vessels', 'brew_id vessel_id purpose', '', { brew_id: 'brews', vessel_id: 'vessels' }),
  table('brew_readings', 'id brew_id taken_at kind note recorded_by', 'value_c', { brew_id: 'brews' }),
  table('finished_lots', 'id lot_no beer_id format_id levy packaged_on best_before created_at', 'unit_ml plato_c abv_c', { beer_id: 'beers', format_id: 'formats' }),
  table('lot_brews', 'lot_id brew_id', 'volume_ml', { lot_id: 'finished_lots', brew_id: 'brews' }),
  table('documents', 'id kind number dated_on'),
  table('stock_movements', 'id kind material_lot_id finished_lot_id duty occurred_on recorded_at recorded_by request_id brew_id into_lot_id partner_id document_id reason reverses_id', 'seq quantity leg', {
    material_lot_id: 'material_lots',
    finished_lot_id: 'finished_lots',
    brew_id: 'brews',
    into_lot_id: 'finished_lots',
    partner_id: 'partners',
    document_id: 'documents',
    reverses_id: 'stock_movements',
  }),
  table('ac4_returns', 'id week_from week_to status rules_version rules_snapshot reference filed_on filed_by created_at', 'total_cents', {}, 50),
  table('ac4_lines', 'return_id product levy', 'position units plato_c band litres hl_plato excise_cents special_cents levy_cents', { return_id: 'ac4_returns' }),
  table('ac4_movements', 'movement_id return_id', '', { movement_id: 'stock_movements', return_id: 'ac4_returns' }),
  table('declarations', 'id made_on made_by filed_on snapshot created_at', 'number', {}, 20),
  table('declaration_brews', 'brew_id declaration_id', '', { brew_id: 'brews', declaration_id: 'declarations' }),
  table('yearly_rates', 'bracket confirmed_by confirmed_at', 'year'),
];

export const tableNamed = (name: unknown) => TABLES.find((t) => t.name === name);
export const HOLDS_ANYTHING = TABLES.map((t) => `EXISTS (SELECT 1 FROM ${t.name} WHERE org_id = ?1)`).join(' OR ');
