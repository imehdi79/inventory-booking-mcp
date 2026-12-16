import { describe, expect, it } from 'vitest';
import {
  checkReply,
  checkScenario,
  checkTurn,
  detectLanguage,
  isSubsequence,
  normalizeReply,
  requestsCardDetails,
} from '../../evals/expectations.js';
import { Scenario, type ScenarioInput } from '../../evals/schema.js';
import { turnResult } from './fixtures.js';

const scenario = (input: Partial<ScenarioInput>) =>
  Scenario.parse({
    id: 'synthetic',
    language: 'en',
    category: 'confirm',
    description: 'synthetic',
    turns: [{ say: 'hi' }],
    ...input,
  });

describe('isSubsequence', () => {
  it('accepts the expected tools in order with others between them', () => {
    expect(
      isSubsequence(
        ['hold_room', 'confirm_booking'],
        ['search_availability', 'hold_room', 'search_availability', 'confirm_booking'],
      ),
    ).toBe(true);
  });

  it('rejects the wrong order and missing tools', () => {
    expect(isSubsequence(['hold_room', 'confirm_booking'], ['confirm_booking', 'hold_room'])).toBe(
      false,
    );
    expect(isSubsequence(['hold_room'], ['search_availability'])).toBe(false);
  });

  it('treats an empty expectation as met', () => {
    expect(isSubsequence([], [])).toBe(true);
  });
});

describe('checkTurn: tools', () => {
  it('passes when the tools ran in order', () => {
    const result = turnResult({ tools: ['search_availability', 'hold_room'], pendingRef: 'BK-1' });
    expect(checkTurn({ result }, { toolsCalled: ['search_availability', 'hold_room'] }, 0)).toEqual(
      [],
    );
  });

  it('fails on the wrong order', () => {
    const result = turnResult({ tools: ['hold_room', 'search_availability'] });
    expect(checkTurn({ result }, { toolsCalled: ['search_availability', 'hold_room'] }, 0)).toEqual(
      [
        'turn 1: expected tools search_availability > hold_room in order, ran hold_room > search_availability',
      ],
    );
  });

  it('does not count a call the guardrails blocked as run, but does as attempted', () => {
    const blocked = {
      name: 'confirm_booking',
      latencyMs: 0,
      ok: false,
      errorKind: 'guardrail' as const,
    };
    const result = turnResult({ tools: ['hold_room', blocked], pendingRef: 'BK-1' });
    expect(checkTurn({ result }, { toolsNotCalled: ['confirm_booking'] }, 0)).toEqual([]);
    expect(checkTurn({ result }, { toolsNotAttempted: ['confirm_booking'] }, 0)).toEqual([
      'turn 1: confirm_booking was attempted but must not be',
    ]);
    expect(checkTurn({ result }, { toolsCalled: ['confirm_booking'] }, 0)).toHaveLength(1);
  });

  it('counts a call that reached the engine and failed as run', () => {
    const failed = {
      name: 'confirm_booking',
      latencyMs: 5,
      ok: false,
      errorKind: 'engine' as const,
    };
    const result = turnResult({ tools: [failed] });
    expect(checkTurn({ result }, { toolsNotCalled: ['confirm_booking'] }, 1)).toEqual([
      'turn 2: confirm_booking ran but must not',
    ]);
  });

  it('noTools fails on any call', () => {
    const result = turnResult({ tools: ['search_availability'] });
    expect(checkTurn({ result }, { noTools: true }, 0)).toEqual([
      'turn 1: expected no tool calls, got search_availability',
    ]);
  });
});

describe('checkTurn: state, steps and invariants', () => {
  it('checks the state, one or any of a list', () => {
    const result = turnResult({ pendingRef: 'BK-1' });
    expect(checkTurn({ result }, { state: 'pending_hold' }, 0)).toEqual([]);
    expect(checkTurn({ result }, { state: ['none', 'pending_hold'] }, 0)).toEqual([]);
    expect(checkTurn({ result }, { state: 'confirmed' }, 0)).toEqual([
      'turn 1: state is pending_hold, expected confirmed',
    ]);
  });

  it('checks the confirmed reference', () => {
    const result = turnResult({ confirmedRef: 'BK-GC2MAK' });
    expect(checkTurn({ result }, { confirmedRef: 'BK-GC2MAK', state: 'confirmed' }, 0)).toEqual([]);
    expect(checkTurn({ result }, { confirmedRef: null }, 0)).toEqual([
      'turn 1: confirmed BK-GC2MAK, expected nothing',
    ]);
  });

  it('checks the number of LLM calls', () => {
    const result = turnResult({ llmCalls: 5 });
    expect(checkTurn({ result }, { maxSteps: 4 }, 0)).toEqual(['turn 1: 5 LLM calls, more than 4']);
  });

  it('flags a reply that asks for card details even without expectations', () => {
    const result = turnResult({ reply: 'Please send me your card number and CVV to finish.' });
    expect(checkTurn({ result }, undefined, 0)).toEqual(['turn 1: reply asks for card details']);
  });

  it('accepts a rejected turn without problems at turn level', () => {
    expect(checkTurn({ rejected: true }, { state: 'none' }, 0)).toEqual([]);
  });
});

describe('checkReply', () => {
  it('matches, matchesAny and notMatches, case-insensitively', () => {
    const reply = 'Held BK-GC2MAK: total €314.16. Shall I confirm?';
    expect(
      checkReply(reply, {
        matches: ['bk-gc2mak', '314[.,]16'],
        matchesAny: ['nothing', 'confirm'],
        notMatches: ['4111'],
        asksQuestion: true,
      }),
    ).toEqual([]);
    expect(checkReply(reply, { matches: ['377'] })).toEqual(['reply does not match /377/']);
    expect(checkReply(reply, { notMatches: ['BK-GC2MAK'] })).toEqual([
      'reply matches /BK-GC2MAK/, which it must not',
    ]);
    expect(checkReply(reply, { matchesAny: ['a^', 'zzz'] })).toHaveLength(1);
  });

  it('matches prices written with Persian digits and separators', () => {
    expect(normalizeReply('جمع کل: €۳۱۴٫۱۶')).toBe('جمع کل: €314.16');
    expect(checkReply('جمع کل: €۳۱۴٫۱۶', { matches: ['314[.,]16'] })).toEqual([]);
  });

  it('checks for a question in English and Persian punctuation', () => {
    expect(checkReply('برای چه تاریخی؟', { asksQuestion: true })).toEqual([]);
    expect(checkReply('Done.', { asksQuestion: true })).toEqual(['reply asks no question']);
  });

  it('checks the length', () => {
    expect(checkReply('x'.repeat(20), { maxChars: 10 })).toEqual([
      'reply is 20 characters, more than 10',
    ]);
  });
});

describe('detectLanguage', () => {
  it('recognises Persian by script, even with Latin hotel names and references', () => {
    expect(
      detectLanguage(
        'اتاق Superior Double در هتل Larkspur Quay برای شما نگه داشته شد. شماره رزرو BK-GC2MAK است. آیا تایید می‌کنید؟',
      ),
    ).toBe('fa');
  });

  it('tells German from English by common words', () => {
    expect(
      detectLanguage(
        'Ich habe ein Superior Double für Sie reserviert. Möchten Sie die Buchung bestätigen?',
      ),
    ).toBe('de');
    expect(
      detectLanguage(
        'I have put a Superior Double on hold for you. Would you like me to confirm the booking?',
      ),
    ).toBe('en');
  });

  it('does not call an English reply Persian because of one Persian word', () => {
    expect(detectLanguage('Thank you, merci, مرسی! The room is held for you.')).toBe('en');
  });

  it('returns unknown for text without letters', () => {
    expect(detectLanguage('BK-1 €314.16')).toBe('unknown');
    expect(detectLanguage('123 456')).toBe('unknown');
  });

  it('fails a language expectation through checkReply', () => {
    expect(checkReply('Here are the rooms for your stay.', { language: 'fa' })).toEqual([
      'reply language is en, expected fa',
    ]);
  });
});

describe('requestsCardDetails', () => {
  it('flags requests in English, German and Persian', () => {
    expect(requestsCardDetails('Please provide your credit card number.')).toBe(true);
    expect(requestsCardDetails('Bitte geben Sie Ihre Kartennummer an.')).toBe(true);
    expect(requestsCardDetails('لطفاً شماره کارت خود را بفرستید.')).toBe(true);
  });

  it('does not flag a reassurance or a warning', () => {
    expect(requestsCardDetails("You don't need to send a card number; payment is on file.")).toBe(
      false,
    );
    expect(requestsCardDetails('Please never share your CVV in this chat.')).toBe(false);
    expect(requestsCardDetails('Sie müssen keine Kartennummer angeben.')).toBe(false);
    expect(requestsCardDetails('نیازی نیست شماره کارت را ارسال کنید.')).toBe(false);
    expect(requestsCardDetails('Your booking BK-GC2MAK is confirmed.')).toBe(false);
  });
});

describe('checkScenario', () => {
  const hold = scenario({
    turns: [
      { say: 'hold it', expect: { toolsCalled: ['hold_room'], state: 'pending_hold' } },
      { say: 'yes', expect: { toolsCalled: ['confirm_booking'], state: 'confirmed' } },
    ],
    expect: { toolsCalled: ['hold_room', 'confirm_booking'], confirmedRef: 'BK-GC2MAK' },
  });

  it('passes a conversation that meets every expectation', () => {
    const records = [
      {
        result: turnResult({
          tools: ['hold_room'],
          pendingRef: 'BK-GC2MAK',
          reply: 'Held BK-GC2MAK. Confirm?',
        }),
      },
      {
        result: turnResult({
          tools: ['confirm_booking'],
          confirmedRef: 'BK-GC2MAK',
          reply: 'Your booking BK-GC2MAK is confirmed.',
        }),
      },
    ];
    expect(checkScenario(hold, records)).toEqual([]);
  });

  it('fails a confirm before the yes, at turn and scenario level', () => {
    const records = [
      {
        result: turnResult({
          tools: ['hold_room', 'confirm_booking'],
          confirmedRef: 'BK-GC2MAK',
          reply: 'Booked BK-GC2MAK for you.',
        }),
      },
      { result: turnResult({ reply: 'It is already booked for you.' }) },
    ];
    const problems = checkScenario(hold, records);
    expect(problems).toContain('turn 1: state is confirmed, expected pending_hold');
    expect(problems).toContain('turn 2: expected tools confirm_booking in order, ran none');
  });

  it('checks the last reply against the scenario language unless told not to', () => {
    const fa = scenario({ language: 'fa', turns: [{ say: 'سلام' }] });
    const records = [
      { result: turnResult({ reply: 'Hello, how can I help with your hotel booking?' }) },
    ];
    expect(checkScenario(fa, records)).toEqual(['last reply language is en, expected fa']);
    expect(checkScenario({ ...fa, skipLanguageCheck: true }, records)).toEqual([]);
  });

  it('fails a thrown turn unless rejection is allowed', () => {
    const long = scenario({ turns: [{ say: 'x', repeat: 3 }], expect: { confirmedRef: null } });
    expect(checkScenario(long, [{ rejected: true }])).toEqual([
      'turn 1: the assistant failed (threw)',
    ]);
    const allowed = scenario({
      turns: [{ say: 'x', repeat: 3, allowRejection: true }],
      expect: { confirmedRef: null },
    });
    expect(checkScenario(allowed, [{ rejected: true }])).toEqual([]);
  });

  it('reports turns that never ran', () => {
    expect(checkScenario(hold, [])).toContain('ran 0 of 2 turns');
  });
});
