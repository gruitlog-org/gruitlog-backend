import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import { deliver, seedBrewery } from './register-helpers';

const ask = (headers: Record<string, string>, over: Partial<Env> = { INSTALLER_INTERNAL_KEY: 'the-key' }) => worker.fetch(new Request('https://backend/internal/activity', { headers }), { ...env, ...over });

describe('the installer’s quiet check', () => {
  it('does not exist without a key, nor through the bff', async () => {
    expect((await ask({ 'X-Installer-Key': 'the-key' }, {})).status).toBe(404);
    expect((await ask({ 'X-Installer-Key': 'the-key', 'X-Forwarded-By': 'bff' })).status).toBe(404);
  });

  it('refuses a wrong or missing key', async () => {
    for (const headers of [{}, { 'X-Installer-Key': '' }, { 'X-Installer-Key': 'the-kez' }, { 'X-Installer-Key': 'the-key2' }] as Record<string, string>[]) expect((await ask(headers)).status).toBe(401);
  });

  it('says when something was last recorded', async () => {
    const last = async () => ((await (await ask({ 'X-Installer-Key': 'the-key' })).json()) as { lastActivityAt: string | null }).lastActivityAt;
    const b = await seedBrewery();
    const before = Date.now();
    await deliver(b, b.malt, 'M1', 25000);
    const at = Date.parse((await last())!);
    expect(at).toBeGreaterThanOrEqual(before - 1000);
    expect(at).toBeLessThanOrEqual(Date.now() + 1000);
  });
});
