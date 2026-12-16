# Fixtures

`live-2026-12-10/` holds responses recorded from the public demo engines on 2026-12-10:

- `inventory/`: `https://inventory-api.mehdify.com` as Carl Clerk (no costs) and Ava Admin (costs).
- `booking/`: `https://booking-api.mehdify.com` as Alex Agent (sell prices only) and Maya Manager
  (price, net, sell and margin), for a stay of 18 to 20 December 2026, plus a one-night Friday
  stay where the Standard Double is not bookable (`MIN_LOS`).

`local-2026-12-16/booking/` holds the booking engine's write endpoints, recorded on 2026-12-16 from
a local engine (`docker compose` in the engines repo, seeded demo data, `http://localhost:4102`) by
`scripts/record-write-fixtures.ts`, which refuses to run against the live demo. Each file is one
exchange: the user, the request (method, path, body) and the engine's response (status, whether the
engine replayed it from its idempotency store, body). It covers, for a stay at Larkspur Quay from
12 to 14 January 2027 (Superior Double, BAR) as Alex Agent unless noted:

- holds (`hold-*`), one as Maya Manager (price, net, sell and margin), and the booking read back;
- confirm with `tok_ok`, and the same Idempotency-Key again (replayed);
- `tok_declined` (402 `PAYMENT_DECLINED`, replayed on retry), `tok_timeout` (504 `PAYMENT_TIMEOUT`,
  then the same key confirms);
- a hold cancelled by Maya, then confirmed by Alex (409 `INVALID_TRANSITION`), and a hold left to
  expire (409 `HOLD_EXPIRED`; the replayed hold and the booking still read `held`, so expiry is
  decided from `holdExpiresAt`), then the same stay held again under a new key;
- `NO_AVAILABILITY` (5 Family Rooms), `RESTRICTION_VIOLATED` (one night in a Standard Double,
  `MIN_LOS`), `FORBIDDEN` (Fiona Desk, front desk), and `REQUEST_IN_PROGRESS` (two identical holds
  sent at once with one key);
- the booking list Alex sees after all of it, and the three users' login profiles (`me-*.json`).

The fake engines answer repeats of one request in recording order (listed in
`test/support/fake-engines.ts`) and replay an Idempotency-Key's first answer like the engine does.
The local engine runs in development mode, so its 504 body also carries a stack trace; the server
never passes it on.

Recorded bodies are unchanged except that login tokens are not stored: the fake engines in
`test/support/fake-engines.ts` issue their own. The 401 body the fake returns is not recorded; it
follows the engines' error catalogue (`UNAUTHENTICATED`).

Tests never call the live engines. `pnpm smoke` does, against the built server; see
`scripts/smoke.ts`. To record a new fixture, follow `.claude/skills/add-mcp-tool/SKILL.md`.
