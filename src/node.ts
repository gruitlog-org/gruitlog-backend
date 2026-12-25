// gruitlog-backend outside Cloudflare: the same Worker code on Node, its
// database as D1 on SQLite (node/d1.ts). From the environment:
//   BACKEND_DB   its SQLite file (default /data/backend.db)
//   PORT         to listen on (default 8080)
//   every var and secret by its own name (PUBLIC_BASE_URL, ...)
// Its schema and migrations are read from next to the bundle, or from
// DB_SCHEMA / DB_MIGRATIONS.
import { serve } from '@hono/node-server';
import { readFileSync } from 'node:fs';
import type { Env } from './env';
import worker from './index';
import { NodeD1Database } from './node/d1';
import { migrate, readMigrations } from './node/migrate';

export const openDatabase = (environment: NodeJS.ProcessEnv) => new NodeD1Database(environment.BACKEND_DB || '/data/backend.db');

export function migrateDatabase(environment: NodeJS.ProcessEnv, db: NodeD1Database) {
  const here = (relative: string) => new URL(relative, import.meta.url).pathname;
  return migrate(db, readFileSync(environment.DB_SCHEMA || here('../schema.sql'), 'utf8'), readMigrations(environment.DB_MIGRATIONS || here('../migrations')));
}

export function start(environment: NodeJS.ProcessEnv = process.env) {
  if (!environment.PUBLIC_BASE_URL) throw new Error('PUBLIC_BASE_URL is required');
  const strings = Object.fromEntries(Object.entries(environment).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  const env = { ...strings, DB: openDatabase(environment) as unknown as D1Database } as unknown as Env;
  const port = Number(environment.PORT || 8080);
  return serve({ fetch: (request) => worker.fetch(request, env), port }, () => console.log(`gruitlog-backend listening on :${port}`));
}
