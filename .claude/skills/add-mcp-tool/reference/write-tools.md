# Write tools: extra rules

For any tool that changes data in an engine (reserve stock, hold or confirm a room, request an
adjustment). Read this together with `docs/tool-design.md`.

## Safe to retry

Every state-changing engine endpoint requires an `Idempotency-Key` header (8 to 128 characters,
`[A-Za-z0-9_-]`). The same key always returns the first result; that is how the engines guarantee
"confirm after a timeout charges once".

- The tool takes no key from the model. It derives one from the operation and its inputs, for
  example a hash of `hold_room` + property + room type + dates + guest name, so a model that
  retries the same call gets the same hold instead of a second one.
- A deliberate second identical operation needs a distinguishing input (a guest name, an order
  reference); make that input required where duplicates are plausible.
- Handle `REQUEST_IN_PROGRESS` (409) by telling the model to retry shortly with the same request.

## Two steps for money and stock

- Follow the engine's own flow: `hold_room` creates a hold with a TTL; a separate `confirm_booking`
  confirms it. Never combine hold and confirm in one tool.
- The result of the first step says what the second step will do and what it costs, so the model
  can ask the user before confirming.

## Never act as the human approver

- Maker-checker stays human: there is no tool that approves or rejects an adjustment. A
  `request_adjustment` tool may create a request; above the engine's threshold it waits for a
  manager, and the tool result says so.
- Do not add a tool whose only purpose is to undo another tool's safety step.

## Annotations and errors

- `readOnlyHint: false`, `destructiveHint` (true for cancel or issue), `idempotentHint: true`
  (thanks to the derived key), `openWorldHint: true`.
- Map engine refusals to plain words: `INSUFFICIENT_STOCK` (say what is available),
  `NO_AVAILABILITY`, `RESTRICTION_VIOLATED` (list the reasons), `FORBIDDEN` (the configured user may
  not do this; it can't be switched).

## Tests

- Record fixtures against a local engine, not the shared demo.
- Test that a retried call sends the same `Idempotency-Key`, that two different operations send
  different keys, and that a forbidden user gets the plain-words refusal.
