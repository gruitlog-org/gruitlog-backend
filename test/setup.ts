// schema.sql before each test file; safe to repeat.
import { env } from 'cloudflare:test';
import { beforeAll } from 'vitest';

beforeAll(async () => {
  await env.DB.batch((JSON.parse(env.TEST_SCHEMA) as string[]).map((sql) => env.DB.prepare(sql)));
});
