// Beers and their recipes. A saved recipe never changes: saving again makes
// the next version, so every brew keeps the one it was made with.
import type { Context } from './context';
import { ownRows } from './context';
import { json } from '../http';
import { id, list, malformed, name, notFound, optionalWhole, quantity, refuse, whole } from './validate';

interface VersionRow {
  id: string;
  beerId: string;
  version: number;
  targetPlatoC: number;
  wortYieldBp: number | null;
}

// Every beer with its newest recipe. Null: it is made from another beer (aged
// in a barrel, blended), or it was there when the brewery began.
export async function readRecipes(c: Context): Promise<Response> {
  const [beers, versions, lines] = await c.db.batch([
    c.db.prepare('SELECT id, name, archived_at IS NOT NULL AS archived FROM beers WHERE org_id = ? ORDER BY name COLLATE NOCASE').bind(c.org),
    c.db
      .prepare(
        `SELECT id, beer_id AS beerId, version, target_plato_c AS targetPlatoC, wort_yield_bp AS wortYieldBp FROM recipe_versions v
         WHERE org_id = ? AND version = (SELECT MAX(version) FROM recipe_versions n WHERE n.beer_id = v.beer_id)`
      )
      .bind(c.org),
    c.db
      .prepare(
        `SELECT recipe_id AS recipeId, material_id AS materialId, g_per_hl AS gPerHl FROM recipe_lines
         WHERE org_id = ?1 AND recipe_id IN (SELECT id FROM recipe_versions v WHERE org_id = ?1 AND version = (SELECT MAX(version) FROM recipe_versions n WHERE n.beer_id = v.beer_id)) ORDER BY recipe_id, position`
      )
      .bind(c.org),
  ]);
  const byBeer = new Map((versions.results as VersionRow[]).map((v) => [v.beerId, v]));
  const linesOf = (recipeId: string) => (lines.results as { recipeId: string; materialId: string; gPerHl: number }[]).filter((l) => l.recipeId === recipeId).map(({ materialId, gPerHl }) => ({ materialId, gPerHl }));
  return json(
    (beers.results as { id: string; name: string; archived: number }[]).map((b) => {
      const version = byBeer.get(b.id);
      if (!version) return { id: b.id, name: b.name, archived: b.archived === 1, recipe: null };
      const { beerId: _, ...recipe } = version;
      return { id: b.id, name: b.name, archived: b.archived === 1, recipe: { ...recipe, lines: linesOf(recipe.id) } };
    })
  );
}

function readRecipe(body: Record<string, unknown>) {
  if (!Array.isArray(body.lines) || !body.lines.length) throw refuse('recipe_empty');
  return {
    // 1 to 40 degrees Plato: anything else is a typing mistake.
    targetPlatoC: whole(body.targetPlatoC, 'targetPlatoC', { min: 100, max: 4000 }),
    wortYieldBp: optionalWhole(body.wortYieldBp, 'wortYieldBp', { min: 1, max: 10000 }),
    lines: list(body.lines, 'lines', (l) => ({ materialId: id(l.materialId, 'materialId'), gPerHl: quantity(l.gPerHl) })),
  };
}

async function versionStatements(c: Context, beerId: string, recipe: ReturnType<typeof readRecipe>) {
  const materials = await ownRows<{ id: string; unit: string }>(c, 'materials', recipe.lines.map((l) => l.materialId), 'id, unit');
  if ([...materials.values()].some((m) => m.unit !== 'g')) throw malformed('a recipe is in grams');
  const recipeId = crypto.randomUUID();
  return [
    c.db
      .prepare(
        `INSERT INTO recipe_versions (id, org_id, beer_id, version, target_plato_c, wort_yield_bp, created_at)
         SELECT ?1, ?2, id, (SELECT COALESCE(MAX(version), 0) + 1 FROM recipe_versions WHERE beer_id = ?3), ?4, ?5, ?6 FROM beers WHERE id = ?3 AND org_id = ?2`
      )
      .bind(recipeId, c.org, beerId, recipe.targetPlatoC, recipe.wortYieldBp, c.now),
    c.db.prepare("INSERT INTO recipe_lines (recipe_id, position, org_id, material_id, g_per_hl) SELECT ?1, key + 1, ?2, value->>'materialId', value->>'gPerHl' FROM json_each(?3)").bind(recipeId, c.org, JSON.stringify(recipe.lines)),
  ];
}

export async function addBeer(c: Context, body: Record<string, unknown>): Promise<Response> {
  const beerName = name(body.name);
  const beerId = crypto.randomUUID();
  // Only a name: no recipe (yet).
  const version = body.lines === undefined ? [] : await versionStatements(c, beerId, readRecipe(body));
  try {
    await c.db.batch([c.db.prepare('INSERT INTO beers (id, org_id, name) VALUES (?, ?, ?)').bind(beerId, c.org, beerName), ...version]);
  } catch (err) {
    if (String(err).includes('UNIQUE')) throw refuse('name_taken', 409);
    throw err;
  }
  return json({ id: beerId }, 201);
}

// Its name, whether it is archived, and (with lines) a new version of the recipe.
export async function changeBeer(c: Context, beerId: string, body: Record<string, unknown>): Promise<Response> {
  if (!(await c.db.prepare('SELECT 1 FROM beers WHERE id = ? AND org_id = ?').bind(beerId, c.org).first())) throw notFound();
  const statements: D1PreparedStatement[] = [];
  if (body.name !== undefined) statements.push(c.db.prepare('UPDATE beers SET name = ? WHERE id = ?').bind(name(body.name), beerId));
  if (typeof body.archived === 'boolean') statements.push(c.db.prepare('UPDATE beers SET archived_at = ? WHERE id = ?').bind(body.archived ? c.now : null, beerId));
  if (body.lines !== undefined) statements.push(...(await versionStatements(c, beerId, readRecipe(body))));
  if (!statements.length) throw malformed('nothing to change');
  try {
    await c.db.batch(statements);
  } catch (err) {
    if (String(err).includes('UNIQUE')) throw refuse('name_taken', 409);
    throw err;
  }
  return json({ ok: true });
}
