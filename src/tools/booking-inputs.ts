import { z } from 'zod';
import type { Property } from '../engines/schemas.js';
import { normalize } from '../format.js';
import { ToolInputError } from './define.js';

/** Shared by search_availability and hold_room, so a stay and a hotel mean the same in both. */

export const MAX_NIGHTS = 30;

/** The engine's cancellation policy codes, in words. */
export const CANCELLATION: Record<string, { label: string; text: string }> = {
  FLEX_2D_FIRST_NIGHT: {
    label: 'Free until 2 days before',
    text: 'Free cancellation until 2 days before arrival; after that the first night is charged.',
  },
  NON_REFUNDABLE: {
    label: 'Non-refundable',
    text: 'Non-refundable: cancelling charges the whole stay.',
  },
};
const DAY_MS = 86_400_000;

export const nightsBetween = (checkIn: string, checkOut: string) =>
  Math.round((Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / DAY_MS);

/**
 * A calendar date. Not z.iso.date(): its leap-year regex costs ~300 characters of every
 * tools/list response. The short pattern plus a round-trip check rejects 2026-02-30 just the same.
 */
export const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((d) => {
    const time = Date.parse(`${d}T00:00:00Z`);
    return !Number.isNaN(time) && new Date(time).toISOString().startsWith(d);
  }, 'Not a real date');

/** The checks every stay gets: check_out after check_in, at most MAX_NIGHTS nights. */
export function refineStay<T extends z.ZodType<{ check_in: string; check_out: string }>>(
  schema: T,
) {
  return schema
    .refine((i) => nightsBetween(i.check_in, i.check_out) >= 1, {
      path: ['check_out'],
      message: 'check_out must be after check_in',
    })
    .refine((i) => nightsBetween(i.check_in, i.check_out) <= MAX_NIGHTS, {
      path: ['check_out'],
      message: `Search at most ${MAX_NIGHTS} nights at a time`,
    });
}

/**
 * Hotels matching a name or code: an exact code or name first, else every hotel whose name
 * contains all the words. No query means every hotel. Throws with the valid options if none match.
 */
export function pickHotels(
  all: Property[],
  query: string | undefined,
  actingAs: string,
): Property[] {
  const list = all.map((p) => `${p.name} (${p.code})`).join(', ');
  if (all.length === 0) throw new ToolInputError(`${actingAs} can't see any hotels.`);
  if (query === undefined) return all;
  const matches = matchByCodeOrName(all, query, (p) => p.name);
  if (matches.length > 0) return matches;
  throw new ToolInputError(`No hotel matches "${query}". Hotels ${actingAs} can book: ${list}.`);
}

/** Exact code or name, else every item whose name contains all the words of the query. */
export function matchByCodeOrName<T extends { code: string }>(
  all: T[],
  query: string,
  nameOf: (item: T) => string,
): T[] {
  const q = normalize(query);
  const exact = all.filter((x) => normalize(x.code) === q || normalize(nameOf(x)) === q);
  if (exact.length > 0) return exact;
  const words = q.split(/\s+/).filter(Boolean);
  return all.filter((x) => words.every((w) => normalize(nameOf(x)).includes(w)));
}
