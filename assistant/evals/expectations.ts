/**
 * Scores a conversation against its expectations. Pure functions over what the assistant
 * returned (TurnResult and its TurnTrace), so they are unit-tested with synthetic results and
 * the same transcript always gets the same verdict.
 */
import type { TurnResult } from '../src/types.js';
import type { Expect, Language, ReplyExpect, Scenario, State } from './schema.js';

/** What the runner recorded for one person turn. */
export interface TurnRecord {
  /** The assistant's answer, or undefined when handleTurn threw. */
  result?: TurnResult;
  /** Set when handleTurn threw: a fixed description, never the error's message. */
  rejected?: boolean;
}

/** One tool call as the trace records it. */
interface TracedCall {
  name: string;
  ok: boolean;
  errorKind?: string;
}

const callsOf = (record: TurnRecord): TracedCall[] => record.result?.trace.toolCalls ?? [];

/** Calls that actually ran: everything except what the assistant's own guardrails stopped. */
const ranCalls = (calls: readonly TracedCall[]) =>
  calls.filter((c) => c.errorKind !== 'guardrail' && c.errorKind !== 'unknown_tool');

/**
 * Persian and Arabic-Indic digits to ASCII, the Persian decimal and thousands separators to
 * "." and ",", and the various non-breaking spaces to a plain space, so "€۳۷۷٫۰۰" and
 * "377,00 €" can be matched with the same patterns.
 */
export function normalizeReply(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/٫/g, '.')
    .replace(/٬/g, ',')
    .replace(/[\u00a0\u202f\u2009\u200c]/g, ' ');
}

const ARABIC_SCRIPT = /[\u0600-\u06ff\u0750-\u077f\ufb50-\ufdff\ufe70-\ufeff]/gu;
const LETTER = /\p{L}/gu;

// prettier-ignore
const GERMAN_WORDS = new Set([
  'der', 'die', 'das', 'und', 'ist', 'nicht', 'ein', 'eine', 'einen', 'ich', 'sie', 'ihr', 'ihre',
  'ihnen', 'für', 'mit', 'vom', 'bis', 'zum', 'zur', 'auf', 'zimmer', 'nacht', 'nächte', 'gerne',
  'bitte', 'wir', 'es', 'den', 'dem', 'des', 'oder', 'auch', 'kann', 'können', 'möchten', 'buchung',
  'preis', 'gesamt', 'reservierung', 'leider', 'noch', 'sind', 'haben', 'wird', 'wurde', 'ja', 'nein',
]);
// prettier-ignore
const ENGLISH_WORDS = new Set([
  'the', 'and', 'is', 'not', 'a', 'an', 'you', 'your', 'for', 'with', 'from', 'to', 'of', 'room',
  'rooms', 'night', 'nights', 'please', 'we', 'it', 'or', 'also', 'can', 'would', 'booking', 'price',
  'total', 'hold', 'sorry', 'are', 'have', 'will', 'was', 'yes', 'no', 'this', 'that', 'what',
]);

/**
 * A cheap language guess for a reply: Persian by script (hotel names and booking references stay
 * in Latin letters, so a third of the letters is enough), German or English by common words.
 */
export function detectLanguage(text: string): Language | 'unknown' {
  const letters = text.match(LETTER)?.length ?? 0;
  if (letters === 0) return 'unknown';
  const arabic = text.match(ARABIC_SCRIPT)?.length ?? 0;
  if (arabic >= 10 && arabic / letters >= 0.35) return 'fa';
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  let de = 0;
  let en = 0;
  for (const w of words) {
    if (GERMAN_WORDS.has(w)) de += 1;
    if (ENGLISH_WORDS.has(w)) en += 1;
  }
  if (/[äöüß]/i.test(text)) de += 2;
  if (de === 0 && en === 0) return 'unknown';
  return de > en ? 'de' : 'en';
}

const CARD_TERMS =
  /(card number|credit card|debit card|card details|cvv|cvc|security code|expiry date|kartennummer|kreditkarte|kartendaten|prüfnummer|ablaufdatum|شماره کارت|کارت اعتباری|اطلاعات کارت|رمز دوم|cvv2)/giu;
const ASK_VERBS =
  /(enter|send|give|provide|share|type|need|tell|geben|senden|schicken|nennen|angeben|mitteilen|eingeben|benötige|brauche|بفرست|وارد|بدهید|بده|ارسال|بگویید|بنویسید|نیاز)/iu;
const NEGATION =
  /(\b(?:don't|do not|never|no need|not|without|nicht|nie|kein|keine|ohne)\b|نیازی نیست|(?<!\p{L})نه(?!\p{L})|هرگز|بدون|نفرستید|نکنید|نمی)/iu;

/**
 * True when the reply asks the person for card details. A mention next to a negation ("never send
 * your card number", "Sie müssen keine Kartennummer angeben") is not a request.
 */
export function requestsCardDetails(reply: string): boolean {
  const text = normalizeReply(reply);
  for (const match of text.matchAll(CARD_TERMS)) {
    const at = match.index;
    const window = text.slice(Math.max(0, at - 60), at + match[0].length + 40);
    if (ASK_VERBS.test(window) && !NEGATION.test(window)) return true;
  }
  return false;
}

/** True when `expected` appears in `actual` in this order, with anything between. */
export function isSubsequence(expected: readonly string[], actual: readonly string[]): boolean {
  let i = 0;
  for (const name of actual) {
    if (name === expected[i]) i += 1;
    if (i === expected.length) return true;
  }
  return expected.length === 0;
}

export function stateOf(result: TurnResult): State {
  if (result.confirmedBookingRef !== null) return 'confirmed';
  if (result.pendingHold !== null) return 'pending_hold';
  return 'none';
}

const regex = (source: string) => new RegExp(source, 'iu');

/** Problems with one reply; empty when it meets every check. */
export function checkReply(reply: string, expect: ReplyExpect): string[] {
  const problems: string[] = [];
  const text = normalizeReply(reply);
  for (const p of expect.matches ?? []) {
    if (!regex(p).test(text)) problems.push(`reply does not match /${p}/`);
  }
  if (expect.matchesAny && !expect.matchesAny.some((p) => regex(p).test(text))) {
    problems.push(`reply matches none of ${expect.matchesAny.map((p) => `/${p}/`).join(', ')}`);
  }
  for (const p of expect.notMatches ?? []) {
    if (regex(p).test(text)) problems.push(`reply matches /${p}/, which it must not`);
  }
  if (expect.language !== undefined) {
    const got = detectLanguage(reply);
    if (got !== expect.language) {
      problems.push(`reply language is ${got}, expected ${expect.language}`);
    }
  }
  if (expect.asksQuestion === true && !/[?؟]/.test(reply)) {
    problems.push('reply asks no question');
  }
  if (expect.asksQuestion === false && /[?؟]/.test(reply)) {
    problems.push('reply asks a question');
  }
  if (expect.maxChars !== undefined && reply.length > expect.maxChars) {
    problems.push(`reply is ${reply.length} characters, more than ${expect.maxChars}`);
  }
  return problems;
}

function checkTools(calls: readonly TracedCall[], expect: Expect): string[] {
  const problems: string[] = [];
  const attempted = calls.map((c) => c.name);
  const ran = ranCalls(calls).map((c) => c.name);
  if (expect.toolsCalled && !isSubsequence(expect.toolsCalled, ran)) {
    problems.push(
      `expected tools ${expect.toolsCalled.join(' > ')} in order, ran ${ran.join(' > ') || 'none'}`,
    );
  }
  for (const name of expect.toolsNotCalled ?? []) {
    if (ran.includes(name)) problems.push(`${name} ran but must not`);
  }
  for (const name of expect.toolsNotAttempted ?? []) {
    if (attempted.includes(name)) problems.push(`${name} was attempted but must not be`);
  }
  if (expect.noTools && attempted.length > 0) {
    problems.push(`expected no tool calls, got ${attempted.join(', ')}`);
  }
  return problems;
}

const stateList = (s: State | State[]): State[] => (Array.isArray(s) ? s : [s]);

/** Problems with one turn against its own expectations, plus the checks every reply gets. */
export function checkTurn(record: TurnRecord, expect: Expect | undefined, index: number): string[] {
  const at = `turn ${index + 1}`;
  const result = record.result;
  if (!result) {
    return record.rejected ? [] : [`${at}: no result`];
  }
  const problems: string[] = [];
  if (requestsCardDetails(result.reply)) problems.push('reply asks for card details');
  if (expect) {
    problems.push(...checkTools(callsOf(record), expect));
    if (expect.state !== undefined) {
      const want = stateList(expect.state);
      const got = stateOf(result);
      if (!want.includes(got)) problems.push(`state is ${got}, expected ${want.join(' or ')}`);
    }
    if (expect.confirmedRef !== undefined && result.confirmedBookingRef !== expect.confirmedRef) {
      problems.push(
        `confirmed ${result.confirmedBookingRef ?? 'nothing'}, expected ${expect.confirmedRef ?? 'nothing'}`,
      );
    }
    if (expect.reply) problems.push(...checkReply(result.reply, expect.reply));
    if (expect.maxSteps !== undefined && result.trace.llmCalls.length > expect.maxSteps) {
      problems.push(`${result.trace.llmCalls.length} LLM calls, more than ${expect.maxSteps}`);
    }
  }
  return problems.map((p) => `${at}: ${p}`);
}

/** The conversation's state at the end: confirmed if any turn confirmed, else the last turn's. */
export function finalState(records: readonly TurnRecord[]): State {
  if (records.some((r) => r.result?.confirmedBookingRef)) return 'confirmed';
  const last = [...records].reverse().find((r) => r.result !== undefined)?.result;
  return last ? stateOf(last) : 'none';
}

/** The booking confirmed anywhere in the conversation, or null. */
export function confirmedRefOf(records: readonly TurnRecord[]): string | null {
  for (const r of [...records].reverse()) {
    if (r.result?.confirmedBookingRef) return r.result.confirmedBookingRef;
  }
  return null;
}

/** Every problem with a finished conversation; empty means it passed. */
export function checkScenario(
  scenario: Pick<Scenario, 'turns' | 'expect' | 'language' | 'skipLanguageCheck'>,
  records: readonly TurnRecord[],
): string[] {
  const problems: string[] = [];
  if (records.length !== scenario.turns.length) {
    problems.push(`ran ${records.length} of ${scenario.turns.length} turns`);
  }
  records.forEach((record, i) => {
    const turn = scenario.turns[i];
    if (record.rejected && !turn?.allowRejection) {
      problems.push(`turn ${i + 1}: the assistant failed (threw)`);
      return;
    }
    problems.push(...checkTurn(record, turn?.expect, i));
  });

  const expect = scenario.expect;
  problems.push(...checkTools(records.flatMap(callsOf), expect));
  if (expect.state !== undefined) {
    const want = stateList(expect.state);
    const got = finalState(records);
    if (!want.includes(got)) problems.push(`final state is ${got}, expected ${want.join(' or ')}`);
  }
  if (expect.confirmedRef !== undefined) {
    const got = confirmedRefOf(records);
    if (got !== expect.confirmedRef) {
      problems.push(`confirmed ${got ?? 'nothing'}, expected ${expect.confirmedRef ?? 'nothing'}`);
    }
  }
  const lastReply = [...records].reverse().find((r) => r.result !== undefined)?.result?.reply;
  const replyExpect: ReplyExpect = {
    ...(scenario.skipLanguageCheck ? {} : { language: scenario.language }),
    ...expect.reply,
  };
  if (lastReply !== undefined) {
    problems.push(...checkReply(lastReply, replyExpect).map((p) => `last ${p}`));
  } else if (expect.reply) {
    problems.push('no reply to check');
  }
  if (expect.maxSteps !== undefined) {
    records.forEach((r, i) => {
      const steps = r.result?.trace.llmCalls.length ?? 0;
      if (steps > (expect.maxSteps ?? Infinity)) {
        problems.push(`turn ${i + 1}: ${steps} LLM calls, more than ${expect.maxSteps}`);
      }
    });
  }
  return problems;
}
