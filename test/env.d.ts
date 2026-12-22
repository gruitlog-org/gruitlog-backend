import type { Env as WorkerEnv } from '../src/env';

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {
      TEST_SCHEMA: string;
      TEST_MIGRATIONS: string;
      MIGRATED_DB: D1Database;
    }
  }
}
