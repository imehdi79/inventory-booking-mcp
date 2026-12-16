# Tool design rules

How tools in this server are shaped, and why. `test/tool-design.test.ts` enforces the rules marked
**(checked)** on every CI run; `evals/cases.jsonl` measures whether a model actually picks the
right tool with the right arguments.

## 1. One tool per user task, not per endpoint

A tool answers something a person would ask: "how many gloves are in Rotterdam?", "is there a room
at Larkspur Quay for 18 to 20 December?". If that takes several engine calls (look up the
warehouse, then the stock; list hotels, check room sizes, then search each), the tool makes them.
The model should not have to chain three endpoint-shaped tools and carry UUIDs between them.

- At most 15 tools on this server, so the whole list stays cheap to send and easy to choose from. **(checked)**
- Names are `verb_noun` in snake_case: `check_stock`, `search_availability`. **(checked)**

## 2. Inputs use the words people use

- Accept names, codes and SKUs (`"Rotterdam"`, `"RTM"`, `"gloves"`, `"GLV-NIT-M"`) and resolve IDs
  inside the tool. Never ask the model for a UUID.
- snake_case names, and a `.describe()` on every field with an example. **(checked)**
- Validate in the schema (dates, ranges, `check_out` after `check_in`) so bad input is rejected
  before any engine call, with a message that says what to fix.
- Keep schemas lean: every character of a description or pattern is sent to the model with
  `tools/list`.

## 3. Identity is not an input

The server acts as one engine user per engine, chosen by the operator in the environment
(`INVENTORY_USER`, `BOOKING_USER`). See [ADR 0001](adr/0001-task-shaped-tools-and-operator-chosen-identity.md).

- No tool takes a user, role, tenant, token or password. **(checked)**
- The engines decide what that user may see (row-level security and per-role field policies).
  Tools pass the result through: they never add a field the engine left out and never call the
  engine as someone else to "help".
- Every result says who it was produced for (`acting_as`), so the model can explain why costs or
  net prices are missing instead of guessing.

## 4. Descriptions say what and when

- Start with a verb, say what the tool returns and when to use it, give an example question.
  100 to 600 characters. **(checked)**
- Describe the task, not the HTTP call: no endpoint paths. **(checked)**
- Server-wide context (who the server acts as, date format, nightly demo reset) goes in the
  server `instructions`, not repeated in every tool.

## 5. Output: structured plus readable

- Every tool has an `outputSchema` and returns matching `structuredContent`. **(checked)**
- The text content is one summary line plus a Markdown table: what most clients show the model.
- Cap the rows (50 for stock); say when the result was cut and how to narrow it.
- Money is formatted (`€274.18`), with the price basis named (`sell`, `price`, `net`).

## 6. Errors are written for the model

An error message says what happened and what to try next.

- Unknown name: list the valid ones (`No warehouse matches "Berlin". Warehouses: AMS (Amsterdam DC), RTM (Rotterdam Port).`).
- Engine `403`: say which user was refused and that the user can't be changed from a tool call.
- Engine down: say so and suggest trying again; never a stack trace.
- A response that no longer matches the contract is a bug: say so instead of returning half-parsed data.
- Never put a token or password in a message or log.

## 7. Annotations are explicit

- Every tool sets all four hints, `readOnlyHint`, `destructiveHint`, `idempotentHint` and
  `openWorldHint`, to match what its handler does. A hint left out falls back to the MCP default
  (`destructiveHint: true`), so a read-only tool would look destructive. A read-only tool sets
  `destructiveHint: false`. **(checked, and enforced by the `ToolHints` type)**
- `openWorldHint: true`: every tool talks to an external system.

## 8. Write tools

Write tools (`hold_room` and `confirm_booking` so far; `reserve_stock` next) follow the extra rules in
[.claude/skills/add-mcp-tool/reference/write-tools.md](../.claude/skills/add-mcp-tool/reference/write-tools.md):
idempotency keys on every call, the engine's two-step hold and confirm, and no tool that approves
a maker-checker step for a human.

- They are registered only when the operator enables them (`BOOKING_WRITES=enabled`); the default
  server is read-only. `test/tool-design.test.ts` lints them with writes enabled.
- Secrets a write needs (the payment token) are configuration, held by the engine API wrapper,
  and never an input or part of a result.
