import { describe, expect, it } from 'vitest';
import {
  checkConfirmation,
  ConfirmationGate,
  holdFromOutcome,
  isClearYes,
  normalizeText,
} from '../../src/guardrails/confirmation-gate.js';
import type { PendingHold, ToolCall, ToolOutcome } from '../../src/types.js';

const NOW = new Date('2026-12-16T12:00:00Z');
const HOLD: PendingHold = {
  bookingRef: 'BK-1001',
  summary: 'Hold BK-1001 at Larkspur Quay',
  expiresAt: '2026-12-16T12:15:00Z',
  total: 'EUR 188.50',
};
const confirmCall = (bookingRef: unknown = 'BK-1001'): ToolCall => ({
  id: 'c',
  name: 'confirm_booking',
  args: { bookingRef },
});

const holdCall: ToolCall = {
  id: 'h',
  name: 'hold_room',
  args: {
    property: 'LQ',
    room_type: 'Standard Double',
    rate_plan: 'NONREF',
    check_in: '2026-12-18',
    check_out: '2026-12-20',
    rooms: 1,
    guest_name: 'Ana Lima',
  },
};
const holdOutcome: ToolOutcome = {
  content: 'Held.',
  isError: false,
  structured: {
    bookingRef: 'BK-1001',
    bookingId: 'b-1',
    status: 'held',
    holdExpiresAt: '2026-12-16T12:15:00Z',
    total: '€188.50',
    currency: 'EUR',
    hotel: 'Larkspur Quay',
    roomType: 'Standard Double',
    ratePlan: 'NONREF',
  },
};

describe('isClearYes', () => {
  it.each([
    'yes',
    'Yes!',
    'yep, book it',
    'OK go ahead',
    'Yes, confirm BK-1001',
    'ja',
    'Ja, bitte buchen.',
    'Bestätigen',
    'in Ordnung',
    'بله',
    'آره، رزرو کن',
    'تأیید',
    'تایید می‌کنم',
    'باشه',
  ])('accepts %j', (message) => {
    expect(isClearYes(message, { bookingRef: 'BK-1001' })).toBe(true);
  });

  it.each([
    'yes but change the date',
    'yes, but for 2 rooms',
    'Yes, can we do the 22nd instead?',
    'yes?',
    'no',
    "don't book it",
    'I can’t decide yet',
    'not yet',
    'wait',
    'actually another hotel',
    'ok, the other room',
    'nein',
    'ja, aber ein anderes Datum',
    'Ja, stattdessen am Freitag',
    'bestätige nicht',
    'نه',
    'آره ولی تاریخ رو عوض کن',
    'رزرو نکن',
    'تایید نمی‌کنم',
    'بله، برای ۲۲ دسامبر',
    'hello',
    '',
    'yes yes yes yes yes yes yes yes yes yes yes',
  ])('rejects %j', (message) => {
    expect(isClearYes(message, { bookingRef: 'BK-1001' })).toBe(false);
  });

  it('takes extended word lists', () => {
    expect(isClearYes('sí', { yes: ['sí'], notYes: ['no'] })).toBe(true);
    expect(isClearYes('yes', { yes: ['sí'], notYes: ['no'] })).toBe(false);
  });

  it('normalizes Arabic letter forms, hamza and digits', () => {
    expect(normalizeText('تأييد ٢٢ ۲۲')).toBe('تایید 22 22');
  });
});

describe('checkConfirmation (truth table)', () => {
  const base = {
    call: confirmCall(),
    pendingHold: HOLD,
    latestInput: { message: 'yes' },
    holdShownBeforeInput: true,
    now: NOW,
  };

  it('allows a typed yes right after the hold summary', () => {
    expect(checkConfirmation(base)).toEqual({ allowed: true, via: 'typed_yes' });
  });

  it('allows the confirm button for this hold, even with no summary in the reply', () => {
    expect(
      checkConfirmation({
        ...base,
        latestInput: { action: { kind: 'confirm', bookingRef: 'BK-1001' } },
        holdShownBeforeInput: false,
      }),
    ).toEqual({ allowed: true, via: 'action' });
  });

  it.each([
    ['no pending hold', { pendingHold: null }, 'no_pending_hold'],
    ['a different ref in the call', { call: confirmCall('BK-9999') }, 'ref_mismatch'],
    ['no ref in the call', { call: { ...confirmCall(), args: {} } }, 'ref_mismatch'],
    ['an expired hold', { now: new Date('2026-12-16T12:15:00Z') }, 'hold_expired'],
    ['an unparseable expiry', { pendingHold: { ...HOLD, expiresAt: 'soon' } }, 'hold_expired'],
    ['the person said nothing yet', { latestInput: null }, 'no_confirmation'],
    [
      'a button for another hold',
      {
        latestInput: { action: { kind: 'confirm' as const, bookingRef: 'BK-2' } },
      },
      'no_confirmation',
    ],
    ['a decline', { latestInput: { action: { kind: 'decline' as const } } }, 'no_confirmation'],
    ['a yes before the summary was shown', { holdShownBeforeInput: false }, 'hold_not_shown'],
    [
      'yes but change the date',
      { latestInput: { message: 'yes but change the date' } },
      'not_clear_yes',
    ],
    ['an unrelated message', { latestInput: { message: 'what about breakfast' } }, 'not_clear_yes'],
  ] as const)('blocks: %s', (_label, patch, reason) => {
    const decision = checkConfirmation({ ...base, ...patch });
    expect(decision).toMatchObject({ allowed: false, reason });
  });

  it('tells the model what to do instead', () => {
    const decision = checkConfirmation({ ...base, latestInput: { message: 'hmm' } });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) {
      expect(decision.message).toContain('do not call confirm_booking until they say yes');
    }
  });

  it('checks the hold before the yes: an expired hold blocks even a button press', () => {
    const decision = checkConfirmation({
      ...base,
      latestInput: { action: { kind: 'confirm', bookingRef: 'BK-1001' } },
      now: new Date('2026-12-17T00:00:00Z'),
    });
    expect(decision).toMatchObject({ allowed: false, reason: 'hold_expired' });
  });
});

describe('holdFromOutcome', () => {
  it('builds the pending hold and a human summary from hold_room', () => {
    expect(holdFromOutcome(holdCall, holdOutcome)).toEqual({
      bookingRef: 'BK-1001',
      summary:
        'Hold BK-1001 at Larkspur Quay: Standard Double (NONREF), 2026-12-18 to 2026-12-20, ' +
        'guest Ana Lima, total €188.50. Expires 2026-12-16T12:15:00Z.',
      expiresAt: '2026-12-16T12:15:00Z',
      total: '€188.50',
    });
  });

  it('falls back to the arguments and formats a numeric total', () => {
    const hold = holdFromOutcome(
      {
        ...holdCall,
        args: { hotel: 'Larkspur Quay', checkIn: '2026-12-18', checkOut: '2026-12-19' },
      },
      {
        content: 'Held.',
        isError: false,
        structured: {
          bookingRef: 'BK-7',
          holdExpiresAt: '2026-12-16T12:15:00Z',
          total: 90,
          currency: 'EUR',
        },
      },
    );
    expect(hold?.summary).toBe(
      'Hold BK-7 at Larkspur Quay, 2026-12-18 to 2026-12-19, total EUR 90.00. Expires 2026-12-16T12:15:00Z.',
    );
  });

  it.each(['confirmed', 'expired', 'cancelled'])(
    'ignores a replayed hold that is already %s',
    (status) => {
      expect(
        holdFromOutcome(holdCall, {
          ...holdOutcome,
          structured: { ...holdOutcome.structured, status, alreadyExisted: true },
        }),
      ).toBe(null);
    },
  );

  it('ignores errors, other tools and results it does not understand', () => {
    expect(holdFromOutcome(holdCall, { content: 'x', isError: true, errorKind: 'engine' })).toBe(
      null,
    );
    expect(holdFromOutcome({ ...holdCall, name: 'search_availability' }, holdOutcome)).toBe(null);
    expect(
      holdFromOutcome(holdCall, { content: 'x', isError: false, structured: { ref: 1 } }),
    ).toBe(null);
  });
});

describe('ConfirmationGate (per session)', () => {
  const gateWithHold = () => {
    const gate = new ConfirmationGate(() => NOW);
    gate.recordPersonInput({ message: 'Hold the cheapest double for Ana Lima' });
    gate.recordOutcome(holdCall, holdOutcome);
    gate.recordAssistantReply(`I have put ${HOLD.bookingRef} on hold for EUR 188.50. Confirm?`);
    return gate;
  };

  it('blocks a model that confirms unasked, in the same turn as the hold', () => {
    const gate = new ConfirmationGate(() => NOW);
    gate.recordPersonInput({ message: 'book the cheapest room, yes' });
    gate.recordOutcome(holdCall, holdOutcome);
    expect(gate.check(confirmCall())).toMatchObject({
      isError: true,
      errorKind: 'guardrail',
    });
  });

  it('lets other tools through untouched', () => {
    expect(new ConfirmationGate().check({ id: 'x', name: 'hold_room', args: {} })).toBe(null);
  });

  it('allows the yes that follows the summary, then clears the hold once confirmed', () => {
    const gate = gateWithHold();
    gate.recordPersonInput({ message: 'Ja, buchen' });
    expect(gate.check(confirmCall())).toBe(null);
    gate.recordOutcome(confirmCall(), { content: 'Confirmed.', isError: false });
    expect(gate.pendingHold).toBe(null);
    expect(gate.check(confirmCall())).toMatchObject({ errorKind: 'guardrail' });
  });

  it('accepts a Persian yes', () => {
    const gate = gateWithHold();
    gate.recordPersonInput({ message: 'بله، تأیید' });
    expect(gate.check(confirmCall())).toBe(null);
  });

  it('needs the reply right before the yes to show the hold', () => {
    const gate = gateWithHold();
    gate.recordPersonInput({ message: 'Does it include breakfast?' });
    gate.recordAssistantReply('No, breakfast is extra.');
    gate.recordPersonInput({ message: 'ok' });
    expect(gate.check(confirmCall())).toMatchObject({ errorKind: 'guardrail' });
    expect(gate.decide(confirmCall())).toMatchObject({ reason: 'hold_not_shown' });
  });

  it('counts a UI that rendered the hold as shown', () => {
    const gate = new ConfirmationGate(() => NOW);
    gate.recordPersonInput({ message: 'hold it' });
    gate.recordOutcome(holdCall, holdOutcome);
    gate.recordAssistantReply('Done, see the summary below.');
    gate.markHoldShown();
    gate.recordPersonInput({ message: 'yes' });
    expect(gate.check(confirmCall())).toBe(null);
  });

  it('accepts the confirm button for the pending hold', () => {
    const gate = new ConfirmationGate(() => NOW);
    gate.recordOutcome(holdCall, holdOutcome);
    gate.recordPersonInput({ action: { kind: 'confirm', bookingRef: 'BK-1001' } });
    expect(gate.check(confirmCall())).toBe(null);
  });

  it('a decline clears the pending hold', () => {
    const gate = gateWithHold();
    gate.recordPersonInput({ action: { kind: 'decline' } });
    expect(gate.pendingHold).toBe(null);
    expect(gate.decide(confirmCall())).toMatchObject({ reason: 'no_pending_hold' });
  });

  it('a new hold replaces the old one, and an earlier yes does not carry over', () => {
    const gate = gateWithHold();
    gate.recordPersonInput({ message: 'yes' });
    gate.recordOutcome(holdCall, {
      ...holdOutcome,
      structured: { ...holdOutcome.structured, bookingRef: 'BK-2002' },
    });
    expect(gate.pendingHold?.bookingRef).toBe('BK-2002');
    expect(gate.decide(confirmCall('BK-1001'))).toMatchObject({ reason: 'ref_mismatch' });
    expect(gate.decide(confirmCall('BK-2002'))).toMatchObject({ reason: 'hold_not_shown' });
  });

  it('blocks once the hold expired, with an injectable clock', () => {
    let now = NOW;
    const gate = new ConfirmationGate(() => now);
    gate.recordOutcome(holdCall, holdOutcome);
    gate.recordAssistantReply('BK-1001 is on hold.');
    gate.recordPersonInput({ message: 'yes' });
    now = new Date('2026-12-16T12:20:00Z');
    expect(gate.decide(confirmCall())).toMatchObject({ reason: 'hold_expired' });
  });

  it('keeps the hold after a failed confirm', () => {
    const gate = gateWithHold();
    gate.recordPersonInput({ message: 'yes' });
    gate.recordOutcome(confirmCall(), {
      content: 'Payment declined',
      isError: true,
      errorKind: 'engine',
    });
    expect(gate.pendingHold?.bookingRef).toBe('BK-1001');
  });
});

describe('server argument spelling', () => {
  it('reads booking_ref and ignores case, as the server does', () => {
    const gate = new ConfirmationGate(() => new Date('2026-01-01T00:00:00Z'));
    gate.recordOutcome(
      { id: 'h', name: 'hold_room', args: {} },
      {
        content: 'held',
        isError: false,
        structured: {
          bookingRef: 'BK-ABC123',
          bookingId: 'x',
          status: 'held',
          holdExpiresAt: '2026-01-01T00:10:00Z',
          total: '€10.00',
          currency: 'EUR',
        },
      },
    );
    gate.recordPersonInput({ action: { kind: 'confirm', bookingRef: 'bk-abc123' } });
    expect(
      gate.check({ id: 'c', name: 'confirm_booking', args: { booking_ref: 'bk-abc123' } }),
    ).toBeNull();
  });
});
