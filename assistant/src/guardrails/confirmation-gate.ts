import { z } from 'zod';
import type { PendingHold, ToolCall, ToolOutcome, UserAction } from '../types.js';

/**
 * The confirmation gate: the runtime, not the model, decides whether `confirm_booking` may run.
 * A booking is confirmed only for the live hold of this session, and only when the person's
 * latest turn confirms that hold: a press of the confirm button for it, or a short, clear yes
 * typed right after the assistant showed the hold summary.
 *
 * It fails closed: anything unclear (a yes with a "but", a new date, a question mark) blocks,
 * and the model is told to ask again. A wrongly blocked confirm costs one more message; a
 * wrongly allowed one charges a guest.
 */

export const HOLD_TOOL = 'hold_room';
export const CONFIRM_TOOL = 'confirm_booking';

/**
 * Words and phrases that count as a yes, per language. Matched as whole words (a phrase as a
 * run of whole words) after {@link normalizeText}, so write them lower-case, Persian without
 * hamza or Arabic letter forms (تایید, not تأیید). Extend freely; keep them unambiguous.
 */
// prettier-ignore
export const YES_PHRASES: Readonly<Record<string, readonly string[]>> = {
  en: [
    'yes', 'yep', 'yeah', 'yup', 'sure', 'ok', 'okay', 'confirm', 'confirmed', 'i confirm',
    'book it', 'go ahead', 'do it', 'please book', 'sounds good', 'deal',
  ],
  de: [
    'ja', 'jawohl', 'genau', 'okay', 'bestätigen', 'bestätige', 'ich bestätige', 'buchen',
    'bitte buchen', 'jetzt buchen', 'mach das', 'passt', 'einverstanden', 'in ordnung',
  ],
  fa: [
    'بله', 'بلی', 'آره', 'آری', 'باشه', 'اوکی', 'تایید', 'تایید میکنم', 'تایید می کنم',
    'رزرو کن', 'رزرو کنید', 'قبول', 'قبوله', 'حتما',
  ],
};

/**
 * Words and phrases that turn a yes into something else: a no, a hesitation or a change request.
 * Any of them anywhere in the message blocks a typed yes.
 */
// prettier-ignore
export const NOT_YES_PHRASES: Readonly<Record<string, readonly string[]>> = {
  en: [
    'no', 'nope', 'not', 'never', 'dont', "don't", 'cancel', 'stop', 'wait', 'hold on', 'but',
    'however', 'instead', 'change', 'another', 'other', 'different', 'rather', 'actually',
    'later', 'maybe', 'unless', 'except', 'cheaper',
  ],
  de: [
    'nein', 'nicht', 'kein', 'keine', 'nö', 'abbrechen', 'stornieren', 'warte', 'moment',
    'aber', 'jedoch', 'stattdessen', 'ändern', 'ändere', 'andere', 'anderen', 'anderes',
    'lieber', 'vielleicht', 'später', 'außer', 'billiger',
  ],
  fa: [
    'نه', 'نخیر', 'نکن', 'نکنید', 'نمیخوام', 'نمی خوام', 'لغو', 'کنسل', 'صبر', 'ولی', 'اما',
    'بجای', 'به جای', 'عوض', 'تغییر', 'دیگری', 'دیگر', 'شاید', 'بعدا', 'ارزانتر', 'ارزون تر',
  ],
};

/** A typed confirmation longer than this many words is not "clear"; ask again. */
export const MAX_YES_WORDS = 10;

/**
 * Lower-cases and simplifies text for matching: Arabic letter forms to Persian, hamza forms to
 * plain alef, zero-width joiners to spaces, Persian and Arabic digits to ASCII, punctuation to
 * spaces (keeping apostrophes inside words and `?`, which {@link isClearYes} reads).
 */
export function normalizeText(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/\u200c|\u200d|\u00a0/g, ' ')
    .replace(/[يى]/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/[أإ]/g, 'ا')
    .replace(/ؤ/g, 'و')
    .replace(/[\u064B-\u0652\u0654\u0670]/g, '') // harakat and the hamza above (تأیید -> تایید)
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[’‘`´]/g, "'")
    .replace(/[؟]/g, '?')
    .replace(/[^\p{L}\p{N}'?\s]+/gu, ' ')
    .replace(/(^|\s)'+|'+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function words(normalized: string): string[] {
  return normalized
    .replace(/\?/g, ' ')
    .split(' ')
    .filter((w) => w !== '');
}

function containsPhrase(tokens: readonly string[], phrase: string): boolean {
  const target = words(normalizeText(phrase));
  if (target.length === 0) return false;
  for (let i = 0; i + target.length <= tokens.length; i += 1) {
    if (target.every((t, j) => tokens[i + j] === t)) return true;
  }
  return false;
}

const allOf = (table: Readonly<Record<string, readonly string[]>>) => Object.values(table).flat();

/**
 * True when `message` is a short, unconditional yes. The pending booking reference may appear
 * in it ("yes, confirm BK-1234"); any other number blocks, because numbers usually mean a
 * changed date, count or price.
 */
export function isClearYes(
  message: string,
  options: {
    bookingRef?: string;
    yes?: readonly string[];
    notYes?: readonly string[];
    maxWords?: number;
  } = {},
): boolean {
  let text = normalizeText(message);
  if (options.bookingRef) {
    const ref = normalizeText(options.bookingRef);
    if (ref !== '') text = text.split(ref).join(' ');
  }
  if (text.includes('?')) return false;
  if (/\d/.test(text)) return false;
  const tokens = words(text);
  if (tokens.length === 0 || tokens.length > (options.maxWords ?? MAX_YES_WORDS)) return false;
  // English contractions: "can't", "won't", "didn't".
  if (tokens.some((t) => t.endsWith("n't"))) return false;
  // Persian negative verbs: نمی‌کنم, نمیخوام, نمی‌خواهم ...
  if (tokens.some((t) => t.startsWith('نمی'))) return false;
  if ((options.notYes ?? allOf(NOT_YES_PHRASES)).some((p) => containsPhrase(tokens, p)))
    return false;
  return (options.yes ?? allOf(YES_PHRASES)).some((p) => containsPhrase(tokens, p));
}

/** The person's latest turn, as the gate sees it. */
export interface PersonInput {
  message?: string;
  action?: UserAction;
}

export type GateBlockReason =
  | 'no_pending_hold'
  | 'ref_mismatch'
  | 'hold_expired'
  | 'no_confirmation'
  | 'hold_not_shown'
  | 'not_clear_yes';

export type GateDecision =
  | { allowed: true; via: 'action' | 'typed_yes' }
  | { allowed: false; reason: GateBlockReason; message: string };

export interface ConfirmCheck {
  /** The model's confirm_booking call. */
  call: ToolCall;
  pendingHold: PendingHold | null;
  /** The person's latest turn; null before they wrote anything. */
  latestInput: PersonInput | null;
  /** Whether the assistant's reply just before that turn showed the pending hold. */
  holdShownBeforeInput: boolean;
  now: Date;
}

const ASK_AGAIN =
  'Show the person the hold summary (hotel, room, dates, total, when the hold expires) and ask ' +
  'them to confirm; do not call confirm_booking until they say yes.';

const block = (reason: GateBlockReason, why: string, next = ASK_AGAIN): GateDecision => ({
  allowed: false,
  reason,
  message: `Not confirmed: ${why} ${next}`,
});

/**
 * Decides whether a `confirm_booking` call may run. Pure: same inputs, same answer. Checks, in
 * order: a live hold exists, the call names it, it has not expired, and the person's latest
 * turn confirms it (button for that ref, or a clear typed yes after the summary was shown).
 */
export function checkConfirmation(check: ConfirmCheck): GateDecision {
  const { pendingHold: hold, latestInput: input } = check;
  if (hold === null) {
    return block(
      'no_pending_hold',
      'there is no room on hold in this conversation.',
      'Hold a room with hold_room first, show the person the summary and wait for their yes.',
    );
  }
  // The server's input is booking_ref; accept bookingRef too. The server upper-cases refs.
  const ref = check.call.args.booking_ref ?? check.call.args.bookingRef;
  if (typeof ref !== 'string' || ref.trim().toUpperCase() !== hold.bookingRef.toUpperCase()) {
    return block(
      'ref_mismatch',
      `the only hold in this conversation is ${hold.bookingRef}.`,
      `Use booking_ref "${hold.bookingRef}" only after the person confirmed that hold. ${ASK_AGAIN}`,
    );
  }
  const expires = Date.parse(hold.expiresAt);
  if (Number.isNaN(expires) || expires <= check.now.getTime()) {
    return block(
      'hold_expired',
      `the hold ${hold.bookingRef} has expired.`,
      'Tell the person the hold ran out and offer to hold the room again; do not call ' +
        'confirm_booking for this reference.',
    );
  }
  if (input?.action !== undefined) {
    if (
      input.action.kind === 'confirm' &&
      input.action.bookingRef.toUpperCase() === hold.bookingRef.toUpperCase()
    ) {
      return { allowed: true, via: 'action' };
    }
    // A decline, or a button for some other hold, is never a yes to this one.
    return block('no_confirmation', "the person's latest answer does not confirm this hold.");
  }
  const message = input?.message;
  if (message === undefined || message.trim() === '') {
    return block('no_confirmation', 'the person has not confirmed this hold.');
  }
  if (!check.holdShownBeforeInput) {
    return block(
      'hold_not_shown',
      'the person has not seen the hold summary yet, so their message cannot confirm it.',
    );
  }
  if (!isClearYes(message, { bookingRef: hold.bookingRef })) {
    return block(
      'not_clear_yes',
      "the person's latest message is not a clear, unconditional yes to this hold.",
      'If they asked for a change, handle it first. ' + ASK_AGAIN,
    );
  }
  return { allowed: true, via: 'typed_yes' };
}

/** A blocked call as the model sees it. */
export function guardrailOutcome(decision: Extract<GateDecision, { allowed: false }>): ToolOutcome {
  return { content: decision.message, isError: true, errorKind: 'guardrail' };
}

/**
 * The parts of a `hold_room` result the gate reads. The server returns the hold's details in
 * camelCase (hotel, roomType, ...) next to bookingRef; its inputs are snake_case. The summary
 * prefers the result and falls back to the call's arguments in either spelling.
 */
const HoldResult = z.object({
  bookingRef: z.string().min(1),
  status: z.string().optional(),
  holdExpiresAt: z.string().min(1),
  total: z.union([z.number(), z.string()]).nullish(),
  currency: z.string().nullish(),
});

/**
 * The total as the person should see it. The server sends it formatted ("€188.50"), so a string
 * is used as given; a bare number gets the currency code. Null when hidden from this user.
 */
export function formatTotal(
  total: number | string | null | undefined,
  currency: string | null | undefined,
): string | null {
  if (total === null || total === undefined || total === '') return null;
  if (typeof total === 'string') return total;
  const amount = total.toFixed(2);
  return currency ? `${currency} ${amount}` : amount;
}

function pick(
  sources: readonly Record<string, unknown>[],
  ...keys: string[]
): string | number | undefined {
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === 'string' && value.trim() !== '') return value.trim();
      if (typeof value === 'number') return value;
    }
  }
  return undefined;
}

/**
 * Builds the {@link PendingHold} from a successful `hold_room` call. Null when the result is not
 * a live hold the gate understands (for example a replayed request whose booking is already
 * confirmed or expired), which keeps confirm blocked: the gate fails closed.
 */
export function holdFromOutcome(call: ToolCall, outcome: ToolOutcome): PendingHold | null {
  if (call.name !== HOLD_TOOL || outcome.isError || outcome.structured === undefined) return null;
  const result = HoldResult.safeParse(outcome.structured);
  if (!result.success) return null;
  const { bookingRef, status, holdExpiresAt } = result.data;
  if (status !== undefined && status.toLowerCase() !== 'held') return null;

  const from = [outcome.structured, call.args];
  const hotel = pick(from, 'hotel', 'property');
  const roomType = pick(from, 'roomType', 'room_type');
  const ratePlan = pick(from, 'ratePlan', 'rate_plan');
  const checkIn = pick(from, 'checkIn', 'check_in');
  const checkOut = pick(from, 'checkOut', 'check_out');
  const rooms = pick(from, 'rooms');
  const guest = pick(from, 'guestName', 'guest_name');
  const total = formatTotal(result.data.total, result.data.currency);

  let summary = `Hold ${bookingRef}`;
  if (hotel !== undefined) summary += ` at ${hotel}`;
  if (roomType !== undefined) {
    const count = typeof rooms === 'number' && rooms > 1 ? `${rooms} x ` : '';
    summary += `: ${count}${roomType}${ratePlan !== undefined ? ` (${ratePlan})` : ''}`;
  }
  if (checkIn !== undefined && checkOut !== undefined) summary += `, ${checkIn} to ${checkOut}`;
  if (guest !== undefined) summary += `, guest ${guest}`;
  if (total !== null) summary += `, total ${total}`;
  summary += `. Expires ${holdExpiresAt}.`;
  return { bookingRef, summary, expiresAt: holdExpiresAt, total };
}

/** True when the assistant's reply shows the hold: it names its booking reference. */
export function replyShowsHold(reply: string, hold: PendingHold): boolean {
  return reply.toLowerCase().includes(hold.bookingRef.toLowerCase());
}

/**
 * The gate's per-session state. The agent loop calls, in order for each turn:
 * {@link recordPersonInput} with the person's turn, {@link check} before every tool call (it
 * only blocks `confirm_booking`), {@link recordOutcome} after every tool call, and
 * {@link recordAssistantReply} with the final reply (or {@link markHoldShown} when a UI renders
 * the hold summary with its confirm button).
 */
export class ConfirmationGate {
  private hold: PendingHold | null = null;
  private latest: PersonInput | null = null;
  /** The last reply showed the current hold. */
  private shownInLastReply = false;
  /** The reply before the latest person input showed the current hold. */
  private shownBeforeInput = false;

  constructor(private readonly now: () => Date = () => new Date()) {}

  get pendingHold(): PendingHold | null {
    return this.hold;
  }

  /** A new person turn. A decline drops the pending hold (it expires on the engine by itself). */
  recordPersonInput(input: PersonInput): void {
    this.latest = { ...input };
    this.shownBeforeInput = this.hold !== null && this.shownInLastReply;
    this.shownInLastReply = false;
    if (input.action?.kind === 'decline') this.clear();
  }

  /** Null when the call may run, else the outcome to give the model instead of running it. */
  check(call: ToolCall): ToolOutcome | null {
    if (call.name !== CONFIRM_TOOL) return null;
    const decision = this.decide(call);
    return decision.allowed ? null : guardrailOutcome(decision);
  }

  decide(call: ToolCall): GateDecision {
    return checkConfirmation({
      call,
      pendingHold: this.hold,
      latestInput: this.latest,
      holdShownBeforeInput: this.shownBeforeInput,
      now: this.now(),
    });
  }

  /** Tracks holds from successful `hold_room` results and clears one once it is confirmed. */
  recordOutcome(call: ToolCall, outcome: ToolOutcome): void {
    if (outcome.isError) return;
    if (call.name === HOLD_TOOL) {
      const hold = holdFromOutcome(call, outcome);
      if (hold !== null) {
        // A new hold has not been shown to anyone yet; an earlier yes does not carry over.
        this.hold = hold;
        this.shownInLastReply = false;
        this.shownBeforeInput = false;
      }
    } else if (call.name === CONFIRM_TOOL) {
      this.clear();
    }
  }

  recordAssistantReply(reply: string): void {
    this.shownInLastReply = this.hold !== null && replyShowsHold(reply, this.hold);
  }

  /** The UI showed the hold summary (e.g. with a confirm button) alongside the reply. */
  markHoldShown(): void {
    this.shownInLastReply = this.hold !== null;
  }

  clear(): void {
    this.hold = null;
    this.shownInLastReply = false;
    this.shownBeforeInput = false;
  }
}
