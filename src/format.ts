import type { Money } from './engines/schemas.js';

const formatters = new Map<string, Intl.NumberFormat>();

function currencyFormatter(currency: string): Intl.NumberFormat {
  let formatter = formatters.get(currency);
  if (!formatter) {
    formatter = new Intl.NumberFormat('en-GB', { style: 'currency', currency });
    formatters.set(currency, formatter);
  }
  return formatter;
}

/** Digits after the decimal point for a currency: 2 for EUR, 0 for JPY. */
function minorDigits(currency: string): number {
  return currencyFormatter(currency).resolvedOptions().maximumFractionDigits ?? 2;
}

/** { amountMinor: 27418, currency: 'EUR' } -> "€274.18" */
export function formatMoney(money: Money): string {
  return currencyFormatter(money.currency).format(
    money.amountMinor / 10 ** minorDigits(money.currency),
  );
}

/** The engine's unit cost is minor units as a decimal string: ("1850.000000", "EUR") -> "€18.50" */
export function formatUnitCost(minorUnits: string, currency: string): string {
  return currencyFormatter(currency).format(Number(minorUnits) / 10 ** minorDigits(currency));
}

export function markdownTable(headers: string[], rows: (string | number)[][]): string {
  const cell = (value: string | number) => String(value).replace(/\|/g, '\\|');
  return [
    `| ${headers.map(cell).join(' | ')} |`,
    `|${headers.map(() => '---').join('|')}|`,
    ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`),
  ].join('\n');
}

/** plural(1, 'night') -> "1 night", plural(2, 'room') -> "2 rooms" */
export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Case- and accent-insensitive form for matching user input against names and codes. */
export function normalize(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim();
}

/** Why the engine says a stay can't be booked, in words a guest would understand. */
const RESTRICTION_REASONS: Record<string, string> = {
  STOP_SELL: 'the hotel has stopped selling this room for these dates',
  NO_AVAILABILITY: 'sold out on at least one night',
  CTA: 'arrivals are closed on the check-in date',
  CTD: 'departures are closed on the check-out date',
  MIN_LOS: 'the minimum stay is longer than this stay',
};

/** "MIN_LOS" -> "the minimum stay is longer than this stay"; an unknown code is kept as it is. */
export function restrictionReason(code: string): string {
  return RESTRICTION_REASONS[code] ?? code;
}
