// /organizations/:org/…: the register. Every member reads; brewers and admins record.
import type { Env } from '../env';
import { errorJson } from '../errors';
import { json, readBody } from '../http';
import { requireRole } from '../organizations/auth';
import { fileDeclaration, makeDeclaration, readDeclarations } from '../excise/declarations';
import { fileReturn, readReturn, readReturns } from '../excise/returns';
import { confirmRate, readRates } from '../excise/rate';
import { readRegister } from '../excise/registers';
import { readTasks } from '../excise/tasks';
import { changeBrew, planBrew, readBrew, readBrews, recordConsumption, recordReading, setVessels } from './brews';
import type { Context } from './context';
import { adjust, reverse } from './ledger';
import { importAll } from './import';
import { addToList, changeInList, importList, LIST_NAMES, readList } from './lists';
import { readLot, readLots, recordOutgoing, recordPackaging } from './lots';
import { materialLot, materialStock, recordDelivery } from './materials';
import { addBeer, changeBeer, readRecipes } from './recipes';
import { searchLots, traceFinished, traceMaterial } from './trace';
import { Refusal } from './validate';

type Body = Record<string, unknown>;
type Handler = (c: Context, params: string[], body: Body, query: URLSearchParams) => Promise<Response>;
// Filing with customs is for admins (docs: DOMAIN_MODEL.md, Roles).
const ADMIN_ONLY = /^excise\/(returns|rate)$/;

const LISTS = `(${LIST_NAMES.join('|')})`;
const ID = '([^/]+)';
const ROUTES = (
  [
    ['GET', LISTS, (c, [list]) => readList(c, list)],
    ['POST', LISTS, (c, [list], body) => addToList(c, list, body)],
    ['POST', `${LISTS}/import`, (c, [list], body) => importList(c, list, body)],
    ['POST', 'import', (c, _, body) => importAll(c, body)],
    ['PATCH', `${LISTS}/${ID}`, (c, [list, id], body) => changeInList(c, list, id, body)],
    ['GET', 'recipes', (c) => readRecipes(c)],
    ['POST', 'recipes', (c, _, body) => addBeer(c, body)],
    ['PATCH', `recipes/${ID}`, (c, [id], body) => changeBeer(c, id, body)],
    ['POST', 'deliveries', (c, _, body) => recordDelivery(c, body)],
    ['GET', 'material-lots', (c, _, __, query) => materialStock(c, query.has('all'))],
    ['GET', `material-lots/${ID}`, (c, [id]) => materialLot(c, id)],
    ['POST', `material-lots/${ID}/adjust`, (c, [id], body) => adjust(c, 'material', id, body)],
    ['GET', 'brews', (c) => readBrews(c)],
    ['POST', 'brews', (c, _, body) => planBrew(c, body)],
    ['GET', `brews/${ID}`, (c, [id]) => readBrew(c, id)],
    ['PATCH', `brews/${ID}`, (c, [id], body) => changeBrew(c, id, body)],
    ['PUT', `brews/${ID}/vessels`, (c, [id], body) => setVessels(c, id, body)],
    ['POST', `brews/${ID}/consumption`, (c, [id], body) => recordConsumption(c, id, body)],
    ['POST', `brews/${ID}/readings`, (c, [id], body) => recordReading(c, id, body)],
    ['GET', 'lots', (c, _, __, query) => readLots(c, query.has('all'))],
    ['POST', 'lots', (c, _, body) => recordPackaging(c, body)],
    ['GET', `lots/${ID}`, (c, [id]) => readLot(c, id)],
    ['POST', `lots/${ID}/outgoing`, (c, [id], body) => recordOutgoing(c, id, body)],
    ['POST', `lots/${ID}/adjust`, (c, [id], body) => adjust(c, 'finished', id, body)],
    ['POST', `movements/${ID}/reverse`, (c, [id], body) => reverse(c, id, body)],
    ['GET', 'trace', (c, _, __, query) => searchLots(c, query.get('q'))],
    ['GET', `trace/material/${ID}`, (c, [id]) => traceMaterial(c, id)],
    ['GET', `trace/finished/${ID}`, (c, [id]) => traceFinished(c, id)],
    ['GET', 'tasks', (c) => readTasks(c)],
    ['GET', 'excise/returns', (c) => readReturns(c)],
    ['POST', 'excise/returns', (c, _, body) => fileReturn(c, body)],
    ['GET', `excise/returns/${ID}`, (c, [id]) => readReturn(c, id)],
    ['GET', 'excise/rate', (c) => readRates(c)],
    ['POST', 'excise/rate', (c, _, body) => confirmRate(c, body)],
    ['GET', 'declarations', (c) => readDeclarations(c)],
    ['POST', 'declarations', (c, _, body) => makeDeclaration(c, body)],
    ['PATCH', `declarations/${ID}`, (c, [id], body) => fileDeclaration(c, id, body)],
    ['GET', 'registers/(materials|finished)', (c, [side], _, query) => readRegister(c, side as 'materials' | 'finished', query)],
  ] as [string, string, Handler][]
).map(([method, path, handle]) => ({ method, pattern: new RegExp(`^${path}$`), handle }));

export async function dispatchRegisterRoute(request: Request, env: Env, pathname: string): Promise<Response | null> {
  const [, org, rest] = pathname.match(/^\/organizations\/([^/]+)\/(.+)$/) ?? [];
  if (!org) return null;
  const route = ROUTES.find((r) => r.method === request.method && r.pattern.test(rest));
  if (!route) return null;
  const access = await requireRole(request, env, org, route.method === 'GET' ? undefined : ADMIN_ONLY.test(rest) ? ['admin'] : ['admin', 'brewer']);
  if (access instanceof Response) return access;
  const context: Context = { db: env.DB, org, by: access.caller.name || access.caller.email, now: new Date().toISOString() };
  try {
    return await route.handle(context, rest.match(route.pattern)!.slice(1), route.method === 'GET' ? {} : await readBody(request), new URL(request.url).searchParams);
  } catch (err) {
    if (!(err instanceof Refusal)) throw err;
    return err.code ? errorJson(err.code, err.status, err.params) : json({ error: err.message }, err.status);
  }
}
