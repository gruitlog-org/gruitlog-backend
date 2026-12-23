// Notifications: on and off on one's own device, and once a day what is due.
// The browser makers' push service is a stand-in; the test decrypts what it got.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import type { Task } from '../src/excise/tasks';
import { addDays } from '../src/excise/days';
import worker from '../src/index';
import { isTold } from '../src/notify/daily';
import { line, textsIn } from '../src/notify/texts';
import { b64url, fromB64url, parseSubscription } from '../src/notify/web-push';
import { api, seedOrg, type TestUser } from './helpers';
import { deliver, planBrew, rid, seedBrewery, TODAY } from './register-helpers';

const te = (s: string) => new TextEncoder().encode(s);
const cat = (...p: Uint8Array[]) => Uint8Array.from(p.flatMap((x) => [...x]));
const subtle = crypto.subtle;
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: string | Uint8Array, length: number) {
  const key = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: typeof info === 'string' ? te(info) : info }, key, length * 8));
}
let n = 0;
async function browser() {
  const pair = (await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
  const own = new Uint8Array((await subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const endpoint = `https://fcm.googleapis.com/fcm/send/${++n}`;
  return {
    endpoint,
    subscription: { endpoint, keys: { p256dh: b64url(own), auth: b64url(auth) } },
    // What a browser does with a message (RFC 8291).
    async read(body: Uint8Array) {
      const sender = body.slice(21, 21 + body[20]);
      const key = await subtle.importKey('raw', sender, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
      const secret = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: key, $public: key } as unknown as SubtleCryptoDeriveKeyAlgorithm, pair.privateKey, 256));
      const ikm = await hkdf(auth, secret, cat(te('WebPush: info\0'), own, sender), 32);
      const aes = await subtle.importKey('raw', await hkdf(body.slice(0, 16), ikm, 'Content-Encoding: aes128gcm\0', 16), 'AES-GCM', false, ['decrypt']);
      const plain = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: await hkdf(body.slice(0, 16), ikm, 'Content-Encoding: nonce\0', 12) }, aes, body.slice(21 + body[20])));
      return JSON.parse(new TextDecoder().decode(plain.slice(0, -1))) as { title: string; body: string; url: string };
    },
  };
}

let pushed: { endpoint: string; headers: Headers; body: Uint8Array }[] = [];
let answer = 201;
let over: Partial<Env> = {};
let publicKey: CryptoKey;
beforeEach(async () => {
  pushed = [];
  answer = 201;
  await env.DB.prepare('DELETE FROM push_devices').run();
  const pair = (await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  publicKey = pair.publicKey;
  over = { WEB_PUSH_KEY: btoa(String.fromCharCode(...new Uint8Array((await subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer))), INSTALLER_INTERNAL_KEY: 'installer-key' };
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    pushed.push({ endpoint: request.url, headers: request.headers, body: new Uint8Array(await request.arrayBuffer()) });
    return new Response(null, { status: answer });
  });
});
afterEach(() => vi.restoreAllMocks());

const push = (method: string, org: string, user: TestUser, body?: unknown, path = '') => api(method, `/organizations/${org}/push${path}`, user, body, over);
async function subscribed(org: string, user: TestUser, locale = 'nl') {
  const b = await browser();
  expect((await push('POST', org, user, { subscription: b.subscription, locale })).status).toBe(200);
  pushed = [];
  return b;
}
const daily = async (headers: Record<string, string> = { 'X-Installer-Key': 'installer-key' }) => {
  const res = await worker.fetch(new Request('https://backend/internal/notify', { method: 'POST', headers }), { ...env, ...over });
  return { status: res.status, body: await res.json<{ sent: number; left: number }>() };
};
const devices = async (org: string) => (await env.DB.prepare('SELECT COUNT(*) AS n FROM push_devices WHERE org_id = ?').bind(org).first<{ n: number }>())!.n;

describe('one’s own device', () => {
  it('on, with a first message that arrives, and off', async () => {
    const org = await seedOrg();
    const key = (await push('GET', org.id, org.brewer)).body.publicKey as string;
    expect(fromB64url(key).length).toBe(65);
    const b = await browser();
    const on = async (user = org.brewer) => (await push('POST', org.id, user, { endpoint: b.endpoint }, '/known')).body.on;
    expect(await on()).toBe(false);
    expect((await push('POST', org.id, org.brewer, { subscription: b.subscription, locale: 'fr' })).status).toBe(200);
    expect((await b.read(pushed[0].body)).title).toBe('Les notifications sont activées');
    expect(await on()).toBe(true);
    expect(await on(org.admin)).toBe(false);

    // Signed with the installation's key, for this push service.
    const [, token, k] = pushed[0].headers.get('Authorization')!.match(/^vapid t=(.+), k=(.+)$/)!;
    expect(k).toBe(key);
    const [head, claims, signature] = token.split('.');
    expect(JSON.parse(new TextDecoder().decode(fromB64url(claims)))).toMatchObject({ aud: 'https://fcm.googleapis.com', sub: env.PUBLIC_BASE_URL });
    expect(await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, fromB64url(signature), te(`${head}.${claims}`))).toBe(true);

    await push('DELETE', org.id, org.admin, { endpoint: b.endpoint });
    expect(await on()).toBe(true);
    await push('DELETE', org.id, org.brewer, { endpoint: b.endpoint });
    expect(await on()).toBe(false);
  });

  it('not for a reader, a stranger, a demo, or an installation without a key', async () => {
    const [org, other] = [await seedOrg(), await seedOrg()];
    for (const user of [org.viewer, other.admin]) for (const method of ['GET', 'POST', 'DELETE']) expect((await push(method, org.id, user, method === 'GET' ? undefined : {})).status).toBe(403);
    expect((await api('GET', `/organizations/${org.id}/push`, org.admin)).body).toEqual({ publicKey: null });
    const demo = `org-${rid()}`;
    await env.DB.prepare("INSERT INTO organizations (id, name, created_at, created_by_sub, demo_expires_at) VALUES (?, 'Demo', '2026-01-01', 'x', '2099-01-01')").bind(demo).run();
    await env.DB.prepare('UPDATE memberships SET org_id = ? WHERE org_id = ? AND role = ?').bind(demo, other.id, 'admin').run();
    expect((await push('GET', demo, other.admin)).body).toEqual({ publicKey: null });
  });

  it('only at the browser makers’ own addresses, and only one that takes messages', async () => {
    const org = await seedOrg();
    const { subscription } = await browser();
    for (const endpoint of ['http://fcm.googleapis.com/x', 'https://evil.test/x', 'https://fcm.googleapis.com.evil.test/x', 'x', 5]) expect(parseSubscription({ ...subscription, endpoint })).toBeNull();
    expect((await push('POST', org.id, org.admin, { subscription: { ...subscription, endpoint: 'https://evil.test/x' } })).status).toBe(400);
    expect(pushed).toEqual([]);
    answer = 403;
    expect(await push('POST', org.id, org.admin, { subscription })).toMatchObject({ status: 502, body: { code: 'push_not_possible' } });
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new TypeError('unreachable'));
    expect((await push('POST', org.id, org.admin, { subscription })).status).toBe(502);
    expect(await devices(org.id)).toBe(0);
  });
});

describe('which day something is told', () => {
  it('the day before, the day itself, the day after, then weekly', () => {
    const told = (kind: Task['kind'], days: number) => isTold({ kind, due: addDays(TODAY, days), about: {}, target: null }, TODAY);
    expect([3, 2, 1, 0, -1, -2, -7, -8, -9, -15].filter((d) => told('return', d))).toEqual([1, 0, -1, -8, -15]);
    expect([1, 0, -1].filter((d) => told('reading', d))).toEqual([0, -1]);
    for (const kind of ['brew_day', 'best_before', 'backup', 'details'] as const) expect(told(kind, 0)).toBe(false);
    expect(isTold({ kind: 'return', due: null, about: {}, target: null }, TODAY)).toBe(false);
  });
});

describe('what it says', () => {
  it('in one’s own language, and never an amount', () => {
    const task: Task = { kind: 'return', due: '2026-12-24', about: { from: '2026-12-14', to: '2026-12-20', totalCents: 12093, over: 0 }, target: null };
    expect(line(textsIn('nl'), task, 1)).toBe('Morgen: accijnsaangifte 14/12 - 20/12 indienen');
    expect(line(textsIn('fr'), task, 0)).toBe('Aujourd’hui: introduire la déclaration d’accises 14/12 - 20/12');
    expect(line(textsIn('en'), task, -8)).toBe('Overdue: file the excise return 14/12 - 20/12');
  });
});

describe('once a day', () => {
  async function busyBrewery() {
    const b = await seedBrewery();
    await deliver(b, b.malt, 'L1', 500_000);
    // Mashed three days ago and not measured since: due today.
    const reading = await planBrew(b);
    await env.DB.prepare("UPDATE brews SET status = 'fermenting', mash_at = ?, wort_ml = 1, wort_plato_c = 1 WHERE id = ?").bind(`${addDays(TODAY, -3)}T09:00:00.000Z`, reading).run();
    // Mashing in four days: to be declared by tomorrow.
    const planned = await planBrew(b);
    await env.DB.prepare('UPDATE brews SET mash_at = ? WHERE id = ?').bind(`${addDays(TODAY, 4)}T09:00:00.000Z`, planned).run();
    return b;
  }

  it('says what is due, to each what is theirs, once', async () => {
    const b = await busyBrewery();
    const [admin, brewer] = [await subscribed(b.id, b.admin), await subscribed(b.id, b.brewer, 'en')];
    expect(await daily()).toEqual({ status: 200, body: { sent: 2, left: 0 } });
    const got = Object.fromEntries(await Promise.all(pushed.map(async (p) => [p.endpoint, await (p.endpoint === admin.endpoint ? admin : brewer).read(p.body)])));
    expect(got[brewer.endpoint]).toMatchObject({ title: 'To do at the brewery', url: '/console' });
    expect(got[brewer.endpoint].body).toMatch(/Today: measure the fermentation of Blond \(brew \d+\)/);
    expect(got[brewer.endpoint].body).toMatch(/Tomorrow: make the brewing declaration for Blond \(brew \d+\)/);
    expect(got[admin.endpoint].body).toContain('Vandaag: gisting meten van Blond');
    expect(pushed[0].headers.get('TTL')).toBe('43200');

    pushed = [];
    expect((await daily()).body).toEqual({ sent: 0, left: 0 });
    expect(pushed).toEqual([]);
    // The next day again.
    await env.DB.prepare('UPDATE push_devices SET notified_on = ?').bind(addDays(TODAY, -1)).run();
    expect((await daily()).body.sent).toBe(2);
  });

  it('nothing due: no message', async () => {
    const org = await seedOrg();
    await subscribed(org.id, org.admin);
    expect((await daily()).body).toEqual({ sent: 0, left: 0 });
    expect(pushed).toEqual([]);
    expect(await devices(org.id)).toBe(1);
  });

  it('a few at a time, over breweries, until all are done', async () => {
    const [a, b] = [await busyBrewery(), await busyBrewery()];
    for (let i = 0; i < 6; i++) await subscribed(a.id, a.admin);
    await subscribed(b.id, b.brewer);
    const sent = [];
    for (let left = 1; left; ) {
      const { body } = await daily();
      sent.push(body.sent);
      left = body.left;
    }
    expect(sent.reduce((x, y) => x + y)).toBe(7);
    expect(sent.length).toBe(3);
  });

  it('a device that is gone, or whose person is, is forgotten', async () => {
    const b = await busyBrewery();
    await subscribed(b.id, b.brewer);
    await env.DB.prepare('DELETE FROM memberships WHERE org_id = ? AND role = ?').bind(b.id, 'brewer').run();
    expect((await daily()).body).toEqual({ sent: 0, left: 0 });
    expect(pushed).toEqual([]);
    expect(await devices(b.id)).toBe(0);

    await subscribed(b.id, b.admin);
    answer = 500;
    await daily();
    expect(await devices(b.id)).toBe(1);
    await env.DB.prepare('UPDATE push_devices SET notified_on = NULL').run();
    answer = 410;
    await daily();
    expect(await devices(b.id)).toBe(0);
  });

  it('for the installer only', async () => {
    expect((await daily({})).status).toBe(401);
    expect((await daily({ 'X-Installer-Key': 'installer-key', 'X-Forwarded-By': 'bff' })).status).toBe(404);
    over = {};
    expect((await daily()).status).toBe(404);
  });
});
