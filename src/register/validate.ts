// Reading what a screen sent. Anything not as agreed ends the request by
// throwing a Refusal; the router turns it into the answer.
import type { ErrorCode, ErrorParams } from '../errors';

export class Refusal extends Error {
  constructor(
    readonly status: number,
    // A code: for the person at the screen. A plain text: a bug in the screen.
    readonly code: ErrorCode | null,
    readonly params?: ErrorParams,
    text?: string
  ) {
    super(text ?? code ?? 'refused');
  }
}
export const refuse = (code: ErrorCode, status = 400, params?: ErrorParams) => new Refusal(status, code, params);
export const malformed = (text: string) => new Refusal(400, null, undefined, text);
export const notFound = () => refuse('not_found', 404);

type Body = Record<string, unknown>;

export function text(value: unknown, field: string, max = 200): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw malformed(`${field} must be a text`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw refuse('text_too_long', 400, { max });
  return trimmed || null;
}
export function name(value: unknown): string {
  const read = text(value, 'name');
  if (!read) throw refuse('name_required');
  return read;
}
export function reason(value: unknown): string {
  const read = text(value, 'reason');
  if (!read) throw refuse('reason_required');
  return read;
}
export function id(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value || value.length > 100) throw malformed(`${field} must be an id`);
  return value;
}
export const optionalId = (value: unknown, field: string) => (value === undefined || value === null ? null : id(value, field));

// The largest a quantity can be: 100 tonnes in grams. More is a typing mistake.
const MAX = 100_000_000;
export function whole(value: unknown, field: string, { min = 0, max = MAX } = {}): number {
  if (!Number.isInteger(value)) throw malformed(`${field} must be a whole number`);
  if ((value as number) < min || (value as number) > max) throw refuse('number_out_of_range', 400, { min, max });
  return value as number;
}
export const optionalWhole = (value: unknown, field: string, range?: { min?: number; max?: number }) => (value === undefined || value === null ? null : whole(value, field, range));
export function quantity(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) <= 0 || (value as number) > MAX) throw refuse('quantity_invalid');
  return value as number;
}

export function oneOf<T extends string>(value: unknown, options: readonly T[], field: string): T {
  if (!(options as readonly unknown[]).includes(value)) throw malformed(`unknown ${field}`);
  return value as T;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
export function day(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DAY.test(value) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) throw malformed(`${field} must be a date`);
  return value;
}
export const optionalDay = (value: unknown, field: string) => (value === undefined || value === null || value === '' ? null : day(value, field));

// The breweries are Belgian; the Worker's own clock is UTC.
export const today = (now = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Brussels' }).format(now);
// The day something happened: not still to come.
export function pastDay(value: unknown, field: string): string {
  const read = day(value, field);
  if (read > today()) throw refuse('date_future');
  return read;
}
export function moment(value: unknown, field: string): string {
  const at = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN;
  if (Number.isNaN(at)) throw malformed(`${field} must be a time`);
  return new Date(at).toISOString();
}
export const optionalMoment = (value: unknown, field: string) => (value === undefined || value === null ? null : moment(value, field));

export function list<T>(value: unknown, field: string, read: (item: Body) => T, { min = 1, max = 50 } = {}): T[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) throw malformed(`${field} must be ${min} to ${max} lines`);
  return value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw malformed(`${field} must be lines`);
    return read(item as Body);
  });
}
