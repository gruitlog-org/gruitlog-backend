// A brewery that never was a real one, gone with everything in it: a demo
// that is over, a copy to practise in. Of any other the database refuses to
// let a register go (the triggers in schema.sql).
import { TABLES } from '../backup/tables';
import type { Env } from '../env';
import { syncAddresses } from './client-access';

export async function deleteBrewery(env: Env, id: string): Promise<void> {
  const members = (await env.DB.prepare('SELECT invited_email AS email FROM memberships WHERE org_id = ?').bind(id).all<{ email: string }>()).results;
  const gone = (table: string, only = '') => env.DB.prepare(`DELETE FROM ${table} WHERE org_id = ?1 AND EXISTS (SELECT 1 FROM organizations WHERE id = ?1 AND (demo_expires_at IS NOT NULL OR copy_of IS NOT NULL))${only}`).bind(id);
  await env.DB.batch([
    ...['push_devices', 'mail_reminders', 'restore_rows'].map((t) => gone(t)),
    // What points at something goes before it. A reversal points at a movement
    // of its own table: those first.
    ...TABLES.map((t) => t.name)
      .reverse()
      .flatMap((t) => (t === 'stock_movements' ? [gone(t, ' AND reverses_id IS NOT NULL'), gone(t)] : [gone(t)])),
    gone('memberships'),
    env.DB.prepare('DELETE FROM organizations WHERE id = ? AND (demo_expires_at IS NOT NULL OR copy_of IS NOT NULL)').bind(id),
  ]);
  await syncAddresses(env, members.map((m) => m.email));
}
