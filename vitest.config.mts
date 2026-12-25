import { readdirSync, readFileSync } from 'node:fs';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

// A .sql file as single statements (D1 wants them one at a time), read here
// so that any change of the schema flows straight into the tests. Comments
// go first (some contain ';'); a trigger's body keeps its own ';'s.
function sqlStatements(file: string): string[] {
  const sql = readFileSync(new URL(file, import.meta.url), 'utf8').replace(/--.*$/gm, '');
  const statements: string[] = [];
  let trigger = '';
  for (const piece of sql.split(';').map((s) => s.trim()).filter(Boolean)) {
    if (trigger || /^CREATE TRIGGER/i.test(piece)) {
      trigger = trigger ? `${trigger}; ${piece}` : piece;
      if (/\bEND$/i.test(piece)) {
        statements.push(trigger);
        trigger = '';
      }
    } else statements.push(piece);
  }
  return statements;
}

const migrations = readdirSync(new URL('./migrations/', import.meta.url))
  .filter((f) => f.endsWith('.sql'))
  .sort()
  .map((name) => ({ name, statements: sqlStatements(`./migrations/${name}`) }));

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: {
              bindings: {
                // The Workers Free plan's limit per invocation (src/query-budget.ts).
                D1_QUERY_LIMIT: '50',
                TEST_SCHEMA: JSON.stringify(sqlStatements('./schema.sql')),
                TEST_MIGRATIONS: JSON.stringify(migrations),
                // Test values, over anything in a developer's own .dev.vars.
                INSTANCE_ADMIN_EMAILS: '*@mail.test, boss@example.test',
                DEFAULT_IDP_ISSUER_URL: 'https://issuer.test/',
                DEFAULT_IDP_CLIENT_ID: '',
                WEB_PUSH_KEY: '',
                DEFAULT_IDP_CLIENT_SECRET: '',
                // Every test makes its own organisation; those about 'single' pass that.
                ORG_CREATION: 'admins',
                PUBLIC_BASE_URL: 'https://gruitlog.test',
              },
              // An empty database: the migrations' (test/installation.test.ts).
              d1Databases: { MIGRATED_DB: 'migrated-test-db' },
              outboundService: () => new Response('no outbound in tests', { status: 502 }),
            },
          }),
        ],
        test: { name: 'cloudflare', include: ['test/*.test.ts'], setupFiles: ['./test/setup.ts'] },
      },
      { test: { name: 'node', environment: 'node', include: ['test/node/*.test.ts'] } },
    ],
  },
});
