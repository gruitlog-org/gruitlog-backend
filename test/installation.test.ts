// A fresh installation gets schema.sql, an existing one the migrations: both
// must end in the same database, and the errors in every text filled in.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { ERROR_TEXTS, errorText } from '../src/errors';

const migrations = JSON.parse(env.TEST_MIGRATIONS) as { name: string; statements: string[] }[];

describe('schema.sql and the migrations', () => {
  it('a fresh database has every migration marked as applied', async () => {
    const { results } = await env.DB.prepare('SELECT name FROM d1_migrations ORDER BY id').all<{ name: string }>();
    expect(results.map((r) => r.name)).toEqual(migrations.map((m) => m.name));
  });

  it('make the same tables, indexes and triggers', async () => {
    const objects = async (db: D1Database) =>
      (await db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY type, name").all<{ type: string; name: string; sql: string }>()).results.map((o) => ({
        ...o,
        sql: o.sql?.replace(/\s+/g, ' '),
      }));
    const fresh = await objects(env.DB);
    for (const m of migrations) await env.MIGRATED_DB.batch(m.statements.map((sql) => env.MIGRATED_DB.prepare(sql)));
    expect(await objects(env.MIGRATED_DB)).toEqual(fresh);
    expect(fresh.length).toBeGreaterThan(3);
  });
});

describe('error texts', () => {
  it('fill in what is given, and never use a long dash', () => {
    expect(errorText('text_too_long', { max: 5 })).toBe('Deze tekst is te lang (hoogstens 5 tekens)');
    for (const text of Object.values(ERROR_TEXTS)) expect(text).not.toMatch(/[\u2013\u2014]/);
  });
});
