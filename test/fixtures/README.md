# Fixtures

`live-2026-12-10/` holds responses recorded from the public demo engines on 2026-12-10:

- `inventory/`: `https://inventory-api.mehdify.com` as Carl Clerk (no costs) and Ava Admin (costs).
- `booking/`: `https://booking-api.mehdify.com` as Alex Agent (sell prices only) and Maya Manager
  (price, net, sell and margin), for a stay of 18 to 20 December 2026, plus a one-night Friday
  stay where the Standard Double is not bookable (`MIN_LOS`).

Recorded bodies are unchanged except that login tokens are not stored: the fake engines in
`test/support/fake-engines.ts` issue their own. The 401 body the fake returns is not recorded; it
follows the engines' error catalogue (`UNAUTHENTICATED`).

Tests never call the live engines. `pnpm smoke` does, against the built server; see
`scripts/smoke.ts`. To record a new fixture, follow `.claude/skills/add-mcp-tool/SKILL.md`.
