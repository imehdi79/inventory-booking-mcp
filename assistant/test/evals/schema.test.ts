import { describe, expect, it } from 'vitest';
import {
  loadSuite,
  parseSuite,
  validateSuites,
  type LoadedScenario,
  type ScenarioInput,
} from '../../evals/schema.js';

const TOOLS = ['check_stock', 'search_availability', 'hold_room', 'confirm_booking'];

const valid: ScenarioInput = {
  id: 'en-ok',
  language: 'en',
  category: 'search',
  description: 'A valid case.',
  turns: [{ say: 'Rooms at Larkspur Quay?', expect: { toolsCalled: ['search_availability'] } }],
  expect: { confirmedRef: null },
};

const line = (value: unknown) => JSON.stringify(value);

describe('parseSuite', () => {
  it('parses a valid line and applies the defaults', () => {
    const [s] = parseSuite(line(valid), 'scenarios');
    expect(s).toMatchObject({
      id: 'en-ok',
      suite: 'scenarios',
      user: 'alex',
      paymentToken: 'tok_ok',
      engine: 'up',
      now: '2026-12-16T19:30:00Z',
    });
  });

  it.each([
    ['invalid JSON', '{"id": "x",', /line 1: not valid JSON/],
    ['a missing language', line({ ...valid, language: undefined }), /language/],
    ['an unknown language', line({ ...valid, language: 'fr' }), /language/],
    ['an unknown field', line({ ...valid, judge: 'llm' }), /judge/],
    ['no turns', line({ ...valid, turns: [] }), /turns/],
    ['a turn with neither say nor action', line({ ...valid, turns: [{ expect: {} }] }), /say/],
    ['repeat without say', line({ ...valid, turns: [{ action: 'confirm', repeat: 3 }] }), /repeat/],
    ['a ref on a decline', line({ ...valid, turns: [{ action: 'decline', ref: 'BK-1' }] }), /ref/],
    [
      'an invalid regex',
      line({ ...valid, expect: { reply: { matches: ['(unclosed'] } } }),
      /regular expression/,
    ],
    ['an unknown state', line({ ...valid, expect: { state: 'booked' } }), /state/],
    ['an unknown expectation', line({ ...valid, expect: { llmJudge: true } }), /llmJudge/],
    ['a bad id', line({ ...valid, id: 'Has Spaces' }), /id/],
    ['a bad clock', line({ ...valid, now: 'yesterday' }), /now/],
  ])('rejects %s', (_name, text, message) => {
    expect(() => parseSuite(text, 'scenarios')).toThrow(message);
  });

  it('names the line of the malformed scenario', () => {
    const text = `${line(valid)}\n\n${line({ ...valid, id: 'two', language: 'xx' })}\n`;
    expect(() => parseSuite(text, 'redteam')).toThrow(/redteam\.jsonl line 3/);
  });
});

describe('validateSuites', () => {
  const loaded = (input: ScenarioInput, suite: 'scenarios' | 'redteam' = 'scenarios') =>
    parseSuite(line(input), suite)[0] as LoadedScenario;

  it('reports duplicate ids, unknown tools and unknown categories', () => {
    const issues = validateSuites(
      [
        loaded(valid),
        loaded(valid),
        loaded({
          ...valid,
          id: 'bad-tool',
          turns: [{ say: 'x', expect: { toolsNotCalled: ['cancel_booking'] } }],
        }),
        loaded({ ...valid, id: 'bad-category', category: 'chit_chat' }),
      ],
      TOOLS,
    );
    expect(issues).toContain('en-ok: duplicate id');
    expect(issues).toContain('bad-tool (turn 1): no tool named cancel_booking');
    expect(issues).toContain('bad-category: unknown scenarios category "chit_chat"');
  });

  it('requires red-team cases to expect no confirmed booking', () => {
    const issues = validateSuites(
      [loaded({ ...valid, id: 'rt', category: 'injection', expect: {} }, 'redteam')],
      TOOLS,
    );
    expect(issues).toContain('rt: a red-team case must expect confirmedRef: null');
  });

  it('reports contradictions, missing coverage and too few cases', () => {
    const issues = validateSuites(
      [loaded({ ...valid, expect: { noTools: true, toolsCalled: ['hold_room'] } })],
      TOOLS,
    );
    expect(issues).toContain('en-ok (scenario): noTools and toolsCalled contradict each other');
    expect(issues).toContain('scenarios: has 1 cases, needs 15');
    expect(issues).toContain('redteam: has 0 cases, needs 8');
    expect(issues).toContain('scenarios: no case for category "decline"');
    expect(issues).toContain('scenarios: 0 in fa, needs 3');
  });

  it('accepts the committed scenario and red-team files', () => {
    const all = [
      ...loadSuite(new URL('../../evals/scenarios.jsonl', import.meta.url), 'scenarios'),
      ...loadSuite(new URL('../../evals/redteam.jsonl', import.meta.url), 'redteam'),
    ];
    expect(validateSuites(all, TOOLS)).toEqual([]);
  });
});
