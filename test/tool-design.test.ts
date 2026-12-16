import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { connect } from './support/connect.js';

/*
 * The rules in docs/tool-design.md, checked against what clients really receive from tools/list.
 * A new tool that breaks one fails CI before a model ever sees it.
 */

/** A tool description starts with what the tool does. Extend the list when a new verb is needed. */
const VERBS = [
  'Look',
  'Search',
  'List',
  'Check',
  'Find',
  'Hold',
  'Confirm',
  'Cancel',
  'Reserve',
  'Request',
  'Issue',
  'Receive',
];
/** The engine user is set by the operator. No tool may let the model choose identity or tenant. */
const IDENTITY_INPUTS =
  /^(user|user_id|email|role|roles|token|password|api_key|as_user|act_as|acting_as|tenant|org|org_id|demo_user)$/;
const MAX_TOOLS = 15;
/** Left out, a hint falls back to the MCP default (destructive, open world), so all are set. */
const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;

// Listed at collection time so every tool gets its own block of tests. The write tools are on,
// so the rules cover every tool the server can expose, not only the default read-only set.
const session = await connect({}, { paymentToken: 'tok_ok' });
const { tools } = await session.client.listTools();
await session.close();

describe('tool design', () => {
  it(`keeps the server at ${MAX_TOOLS} tools or fewer`, () => {
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.length).toBeLessThanOrEqual(MAX_TOOLS);
  });

  describe.each(tools.map((t) => [t.name, t] as const))('%s', (name, tool) => {
    it('is named verb_noun in snake_case', () => {
      expect(name).toMatch(/^[a-z]+(_[a-z]+)+$/);
      expect(name.length).toBeLessThanOrEqual(64);
    });

    it('has a title and a description that starts with what it does', () => {
      expect(tool.title?.length ?? 0).toBeGreaterThan(0);
      const description = tool.description ?? '';
      expect(description.length).toBeGreaterThanOrEqual(100);
      expect(description.length).toBeLessThanOrEqual(600);
      expect(VERBS).toContain(description.split(' ')[0]);
      // Agents should not need to know endpoints; describe the task, not the HTTP call.
      expect(description).not.toMatch(/(^|\s)\/[a-z-]+/);
    });

    it('describes every input and never lets the model pick the user', () => {
      const properties = (tool.inputSchema.properties ?? {}) as Record<
        string,
        { description?: string }
      >;
      for (const [key, schema] of Object.entries(properties)) {
        expect(key, `${name}.${key}`).toMatch(/^[a-z]+(_[a-z]+)*$/);
        expect(
          schema.description?.length ?? 0,
          `${name}.${key} needs a description`,
        ).toBeGreaterThanOrEqual(10);
        expect(key, `${name}.${key} lets the model choose identity`).not.toMatch(IDENTITY_INPUTS);
      }
    });

    it('declares an output schema and all four behaviour hints', () => {
      expect(tool.outputSchema?.type).toBe('object');
      for (const hint of HINTS) {
        expect(typeof tool.annotations?.[hint], `${name}.annotations.${hint}`).toBe('boolean');
      }
      if (tool.annotations?.readOnlyHint) expect(tool.annotations.destructiveHint).toBe(false);
      expect(tool.annotations?.title).toBe(tool.title);
    });

    it('is documented in the README tools table', () => {
      const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
      // Prettier pads table cells, so allow any spacing around the name.
      expect(readme).toMatch(new RegExp(`^\\|\\s*\`${name}\`\\s*\\|`, 'm'));
    });
  });
});
