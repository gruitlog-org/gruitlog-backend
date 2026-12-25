// The same Worker code on Node, on a SQLite file.
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import type net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrateDatabase, openDatabase, start } from '../../src/node';

describe('the backend on Node', () => {
  it('makes its database, creates the brewery, and remembers it after a restart', async () => {
    const environment = {
      BACKEND_DB: path.join(mkdtempSync(path.join(tmpdir(), 'gruitlog-')), 'backend.db'),
      DB_SCHEMA: 'schema.sql',
      DB_MIGRATIONS: 'migrations',
      PORT: '0',
      PUBLIC_BASE_URL: 'https://gruitlog.test',
      INSTANCE_ADMIN_EMAILS: 'an@brouwerij.test',
      DEFAULT_IDP_ISSUER_URL: 'https://issuer.test',
    };
    const db = openDatabase(environment);
    expect(migrateDatabase(environment, db)).toEqual({ fresh: true, applied: [] });
    expect(migrateDatabase(environment, db)).toEqual({ fresh: false, applied: [] });
    db.raw.close();

    const headers = { 'X-User-Sub': 'an', 'X-User-Issuer': 'https://issuer.test', 'X-User-Email': 'an@brouwerij.test', 'X-User-Name': 'An' };
    const run = async (what: (base: string) => Promise<void>) => {
      const server = start(environment);
      if (!server.listening) await once(server, 'listening');
      await what(`http://127.0.0.1:${(server.address() as net.AddressInfo).port}`);
      server.close();
    };
    await run(async (base) => {
      expect((await fetch(`${base}/organizations`, { method: 'POST', headers, body: JSON.stringify({ name: 'Brouwerij Test' }) })).status).toBe(201);
      expect((await fetch(`${base}/organizations`, { method: 'POST', headers, body: JSON.stringify({ name: 'Nog een' }) })).status).toBe(403);
    });
    await run(async (base) => {
      expect(await (await fetch(`${base}/organizations/memberships`, { headers })).json()).toMatchObject({ memberships: [{ name: 'Brouwerij Test', role: 'admin' }], canCreateOrganization: false });
    });
  });
});
