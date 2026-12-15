---
name: add-mcp-tool
description: Add a new MCP tool to inventory-booking-mcp, or change an existing tool's inputs, output or behaviour. Use when asked to expose an engine capability to agents, such as "add a tool to reserve stock" or "let the agent hold a room". Covers design, engine schemas, fixtures, tests, evals and docs.
---

# Add or change an MCP tool

Work through the steps in order. Each ends with a check; don't move on until it passes.

## 1. Design the task, not the endpoint

1. Write the request the tool answers as one sentence a user would say, for example
   "hold a Superior Double at Larkspur Quay for 18 to 20 December for Ms Rossi".
2. Find the endpoints it needs in the engine contract:
   `packages/contracts/src/<inventory|booking>/endpoints.ts` in
   [imehdi79/inventory-booking-engines](https://github.com/imehdi79/inventory-booking-engines).
   If one task needs several calls (resolve a name, then act), they all go in this one tool.
3. Read `docs/tool-design.md`. If the tool changes anything in an engine, also read
   [reference/write-tools.md](reference/write-tools.md).
4. Pick the name (`verb_noun`), the inputs people would naturally give, and the output a model
   needs to answer. Prefer extending an existing tool over adding a near-duplicate.

Check: the tool has no input that chooses a user, role, tenant or token, and needs no UUID from
the model.

## 2. Engine schemas and API method

1. Add the response fields you read to `src/engines/schemas.ts`, mirrored from the contract.
   Restricted fields (costs, prices, margins) are `.optional()`.
2. Add a method to `src/engines/inventory.ts` or `src/engines/booking.ts` that calls
   `client.get` (or the POST helper, for write tools) with that schema.

Check: `pnpm typecheck`.

## 3. The tool

1. Create `src/tools/<verb-noun>.ts` exporting `defineTool({...})`. Copy the layout of
   `src/tools/check-stock.ts`: input schema, output schema, `run`, then helpers.
2. Input: snake_case keys, `.describe()` with an example on every field, defaults where sensible.
3. Output: include `acting_as` (use `describeUser`), cap long lists and say so in `note`.
4. Text: one summary line, then `markdownTable` from `src/format.ts`.
5. Unknown names: throw `ToolInputError` listing the valid options.
6. Annotations: all four hints, matching what `run` does: `readOnlyHint`, `destructiveHint`
   (`false` for read-only tools), `idempotentHint` and `openWorldHint: true`.
7. Register it in `src/tools/index.ts`.

Check: `pnpm test test/tool-design.test.ts` passes for the new tool (it fails until step 7 below
adds the README row; that failure is expected here).

## 4. Fixtures: record, don't invent

1. Record the engine's real responses. On the live demo, log in without a password:
   `GET /auth/demo-users`, then `POST /auth/demo-login` with `{ "userId": "..." }`, and call the
   endpoints with `Authorization: Bearer <token>`. Record as two users whose permissions differ.
   For write endpoints use a local engine (`docker compose` in the engines repo), not the shared demo.
2. Save the bodies under `test/fixtures/live-<yyyy-mm-dd>/<engine>/` without tokens, and note what
   you recorded in `test/fixtures/README.md`.
3. Teach `test/support/fake-engines.ts` the new route. Unknown requests must keep throwing.

Check: the fixtures are byte-for-byte engine output (apart from tokens).

## 5. Tests

Add `test/tools/<verb-noun>.test.ts` using `connect()` from `test/support/connect.ts`:

- the happy path, asserting on `structuredContent`;
- the same call as a second user with different permissions;
- an unknown name, asserting the exact error text with the valid options;
- invalid input rejected before any engine request (`session.engines.requests` stays empty).

Check: `pnpm test`.

## 6. Evals

Add at least 3 lines to `evals/cases.jsonl` for the tool:

- a plain request;
- the same need in other words (synonyms, another language, a SKU instead of a name);
- a near miss that belongs to another tool or to no tool at all.

Match arguments loosely where people phrase things differently (`{"pattern": "Rotterdam|RTM"}`),
exactly where there is one right answer (dates, booleans), and use `"$absent"` for inputs that
must be left out.

Check: `pnpm eval:dry`. Run `pnpm eval --only <id-prefix>` only if the user agrees: it calls the
Claude API and costs money.

## 7. Docs, then finish

1. Add the tool to the README tools table: `| \`tool_name\` | example question | engine | read-only? |`.
2. If configuration or behaviour changed, update the README sections that describe it.
3. Run `pnpm check`. For a read-only tool, also `pnpm build && pnpm smoke` and add a check for the
   new tool to `scripts/smoke.ts`.

Done when `pnpm check` passes and the tool has tests, eval cases and its README row.
