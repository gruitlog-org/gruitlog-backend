// Mail: invitations, the installer's test, and what is due.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import worker from '../src/index';
import { addDays } from '../src/excise/days';
import { api, makeUser, seedOrg } from './helpers';
import { seedBrewery, TODAY } from './register-helpers';

const BREVO: Partial<Env> = { MAIL_CONFIG: JSON.stringify({ provider: 'brevo', apiKey: 'k', fromAddress: 'post@brouwerij.test' }), INSTALLER_INTERNAL_KEY: 'installer-key', INSTANCE_ADMIN_EMAILS: '*@kaboutersoft.test' };
const RESEND: Partial<Env> = { ...BREVO, MAIL_CONFIG: JSON.stringify({ provider: 'resend', apiKey: 'k', fromAddress: 'post@brouwerij.test', fromName: 'De "Proef"' }) };
let mails: { url: string; headers: Headers; body: Record<string, any> }[] = [];
let answer: [number, unknown] = [201, {}];
beforeEach(async () => {
  mails = [];
  answer = [201, {}];
  await env.DB.batch(['push_devices', 'mail_reminders'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const r = new Request(input as RequestInfo, init);
    mails.push({ url: r.url, headers: r.headers, body: await r.json() });
    return Response.json(answer[1], { status: answer[0] });
  });
});
afterEach(() => vi.restoreAllMocks());

describe('an invitation', () => {
  it('is mailed in the brewery’s language, when there is mail', async () => {
    const org = await seedOrg();
    const invite = (email: string, over: Partial<Env>) => api('POST', `/organizations/${org.id}/members`, org.admin, { email, role: 'brewer' }, over);
    expect((await invite('a@b.be', {})).body.mailed).toBe(false);
    expect(mails).toEqual([]);
    expect((await invite('c@b.be', BREVO)).body.mailed).toBe(true);
    expect(mails[0].url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(mails[0].headers.get('api-key')).toBe('k');
    expect(mails[0].body).toMatchObject({ sender: { email: 'post@brouwerij.test', name: 'Test brewery' }, to: [{ email: 'c@b.be' }], subject: 'Uitnodiging voor Test brewery op gruitlog' });
    expect(mails[0].body.textContent).toContain(`als brouwer`);
    expect(mails[0].body.textContent).toContain(`${env.PUBLIC_BASE_URL}/console`);
    expect((await invite('d@b.be', RESEND)).body.mailed).toBe(true);
    expect(mails[1].body).toMatchObject({ from: '"De Proef" <post@brouwerij.test>', to: ['d@b.be'] });
    // The invitation stands when the service refuses; and can be mailed again.
    answer = [401, { message: 'Key not found' }];
    const refused = await invite('e@b.be', BREVO);
    expect(refused).toMatchObject({ status: 201, body: { mailed: false, status: 'pending' } });
    answer = [201, {}];
    const again = (user = org.admin) => api('POST', `/organizations/${org.id}/members/${refused.body.id}/mail`, user, {}, BREVO);
    expect((await again()).body).toEqual({ mailed: true });
    expect((await again(org.brewer)).status).toBe(403);
  });

  it('the installer’s test says what the service said, to an admin of the installation', async () => {
    const boss = { ...makeUser('Baas'), email: 'baas@kaboutersoft.test' };
    const test = (user = boss, over = BREVO, body = {}) => api('POST', '/organizations/mail-test', user, body, over);
    expect((await test(makeUser('X'))).status).toBe(403);
    expect((await test(boss, { ...BREVO, MAIL_CONFIG: undefined })).body.code).toBe('mail_not_set');
    expect((await test()).body).toEqual({ ok: true, to: 'baas@kaboutersoft.test' });
    expect(mails[0].body.textContent).toMatch(/^Dit is een test/);
    answer = [401, { message: 'Key not found' }];
    expect((await test()).body).toMatchObject({ code: 'mail_failed', params: { reason: '401 Key not found' } });
  });
});

describe('what is due, by mail', () => {
  const daily = async (over: Partial<Env>) => (await worker.fetch(new Request('https://backend/internal/notify', { method: 'POST', headers: { 'X-Installer-Key': 'installer-key' } }), { ...env, ...over })).json<{ sent: number; left: number }>();

  it('once a day, to who asked for it and may still know', async () => {
    const b = await seedBrewery();
    const mail = (method: string, user = b.admin, body?: unknown, over = BREVO) => api(method, `/organizations/${b.id}/mail`, user, body, over);
    expect((await mail('GET')).body).toEqual({ offered: true, on: false, address: b.admin.email });
    expect((await mail('GET', b.admin, undefined, {})).body.offered).toBe(false);
    expect((await mail('GET', b.viewer)).status).toBe(403);
    for (const user of [b.admin, b.brewer]) expect((await mail('POST', user, { on: true, locale: 'fr' })).status).toBe(200);
    expect((await mail('GET')).body.on).toBe(true);
    // Mashing four days from now: its declaration is due tomorrow.
    await b.make('brews', { recipeId: b.recipe, mashAt: `${addDays(TODAY, 4)}T07:00:00Z` });
    expect(await daily({ INSTALLER_INTERNAL_KEY: 'installer-key' })).toEqual({ sent: 0, left: 0 });
    expect(await daily(BREVO)).toEqual({ sent: 2, left: 0 });
    expect(mails[0].body.subject).toMatch(/^À faire à la brasserie: /);
    expect(mails[0].body.textContent).toMatch(/^- Demain: .*Blond.*\n\nhttp.*\/console\n\nVous désactivez/);
    expect(await daily(BREVO)).toEqual({ sent: 0, left: 0 });
    // Tomorrow, one of them no longer a member and one who turned it off.
    await env.DB.prepare("UPDATE mail_reminders SET notified_on = '2020-01-01'").run();
    await env.DB.prepare("UPDATE memberships SET role = 'viewer' WHERE org_id = ? AND role = 'brewer'").bind(b.id).run();
    await mail('POST', b.admin, { on: false });
    expect(await daily(BREVO)).toEqual({ sent: 0, left: 0 });
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM mail_reminders').first<{ n: number }>())!.n).toBe(0);
  });
});
