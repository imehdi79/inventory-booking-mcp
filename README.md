# inventory-booking-mcp

[![CI](https://github.com/imehdi79/inventory-booking-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/imehdi79/inventory-booking-mcp/actions/workflows/ci.yml)
[![Live demo smoke test](https://github.com/imehdi79/inventory-booking-mcp/actions/workflows/smoke.yml/badge.svg)](https://github.com/imehdi79/inventory-booking-mcp/actions/workflows/smoke.yml)

An [MCP](https://modelcontextprotocol.io) server that lets AI agents check stock and search hotel
availability in two real, open-source engines, with the engines' own permissions intact: an agent
running as a warehouse clerk never sees costs, and one running as an agency agent sees sell prices
only.

The engines are [imehdi79/inventory-booking-engines](https://github.com/imehdi79/inventory-booking-engines)
(NestJS, PostgreSQL with row-level security), live at
[inventory.mehdify.com](https://inventory.mehdify.com) and [booking.mehdify.com](https://booking.mehdify.com).
The server works against that live demo out of the box.

It also ships a [booking assistant](assistant/README.md): a chat app on top of the server that
books rooms in plain language (English, German, Persian), with a runtime confirmation gate,
swappable model providers, cost and latency logging, conversation evals and a Docker image.

The repo is also a worked example of building with coding agents: shared rules, a custom skill,
hooks, a tool-design lint and tool-selection evals. See [How AI is used in this repo](#how-ai-is-used-in-this-repo).

## Tools

| Tool                  | Answers questions like                                                        | Engine        | Read-only                                                                    |
| --------------------- | ----------------------------------------------------------------------------- | ------------- | ---------------------------------------------------------------------------- |
| `check_stock`         | "How many gloves are in Rotterdam?", "What is running low?"                   | ERP inventory | yes                                                                          |
| `search_availability` | "Any room at Larkspur Quay from 18 to 20 December for 3 people?"              | Hotel booking | yes                                                                          |
| `hold_room`           | "Hold a Superior Double at Larkspur Quay, 12 to 14 January, for Giulia Rossi" | Hotel booking | no: holds rooms, charges nothing; only with `BOOKING_WRITES=enabled`         |
| `confirm_booking`     | "Yes, confirm BK-GC2MAK"                                                      | Hotel booking | no: charges the configured payment token; only with `BOOKING_WRITES=enabled` |

They take the words people use (warehouse, hotel, room type and rate plan names or codes, SKUs or
parts of item names) and resolve IDs themselves.

The two booking write tools are off unless the operator sets `BOOKING_WRITES=enabled`, so the
default server, and anyone pointing it at the shared live demo, stays read-only. They follow the
engine's own two steps: `hold_room` makes a hold that lapses after about 10 minutes and says what
confirming will charge; `confirm_booking` takes only the booking reference and charges the token
in `BOOKING_PAYMENT_TOKEN`, which is configuration and never a tool input. Both derive their
`Idempotency-Key` from the request (never from the model), so a repeated call returns the same
hold, and a retry after a payment timeout charges once. An app that puts these tools in front of
people should also make sure a person said yes before `confirm_booking` runs.

Each tool sets all four MCP annotations, so clients can tell what it does before calling it:

- `check_stock`: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`,
  `openWorldHint: true`. It only reads stock from the inventory engine.
- `search_availability`: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`,
  `openWorldHint: true`. It only reads rooms and prices from the booking engine; nothing is held.
- `hold_room`, `confirm_booking`: `readOnlyHint: false`, `destructiveHint: false`,
  `idempotentHint: true`, `openWorldHint: true`. They create a hold and confirm it; they remove
  nothing, and repeating a call returns the first result instead of acting twice.

What the model receives for "is there a room at Larkspur Quay for the night of 18 December?":

```text
Availability 2026-12-18 to 2026-12-19 (1 night, 1 room) as seen by Alex Agent (agency_agent). Prices are sell prices.

Larkspur Quay (LQ)
| Room type | Rate plan | Rooms left | Per night | Total | Cancellation | Bookable |
|---|---|---|---|---|---|---|
| Superior Double | NONREF | 10 | €169.65 | €169.65 | Non-refundable | yes |
| Superior Double | BAR | 10 | €188.50 | €188.50 | Free until 2 days before | yes |
| Family Room | NONREF | 4 | €215.91 | €215.91 | Non-refundable | yes |
| ... | | | | | | |
| Standard Double | BAR | 58 | €137.09 | €137.09 | Free until 2 days before | no: the minimum stay is longer than this stay |
```

Every result also comes as `structuredContent` that matches the tool's `outputSchema`.

## Quick start

Requires Node 22 or later and pnpm.

```bash
git clone https://github.com/imehdi79/inventory-booking-mcp.git
cd inventory-booking-mcp
pnpm install
pnpm build
```

**Claude Code**

```bash
claude mcp add inventory-booking -- node /absolute/path/to/inventory-booking-mcp/dist/index.js
```

**Claude Desktop** (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "inventory-booking": {
      "command": "node",
      "args": ["/absolute/path/to/inventory-booking-mcp/dist/index.js"]
    }
  }
}
```

Then ask: "What is running low in the warehouses?" or "Find me a room for two at Larkspur Pines
next weekend."

**MCP Inspector:** `pnpm inspector` opens the built server in the
[Inspector](https://github.com/modelcontextprotocol/inspector) to call tools by hand.

## Configuration

All settings are optional environment variables (see [.env.example](.env.example)).

| Variable                                 | Default                             | Meaning                                                                                                       |
| ---------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `INVENTORY_API_URL`                      | `https://inventory-api.mehdify.com` | Inventory engine base URL                                                                                     |
| `BOOKING_API_URL`                        | `https://booking-api.mehdify.com`   | Booking engine base URL                                                                                       |
| `INVENTORY_USER`                         | `carl@kestrel.example`              | Who the agent is in the inventory engine                                                                      |
| `BOOKING_USER`                           | `alex@bluefin.example`              | Who the agent is in the booking engine                                                                        |
| `INVENTORY_PASSWORD`, `BOOKING_PASSWORD` | unset                               | Unset: passwordless demo login. Set: `/auth/login`                                                            |
| `REQUEST_TIMEOUT_MS`                     | `10000`                             | Timeout per engine request                                                                                    |
| `BOOKING_WRITES`                         | `disabled`                          | `enabled` adds `hold_room` and `confirm_booking`                                                              |
| `BOOKING_PAYMENT_TOKEN`                  | unset                               | Payment token `confirm_booking` charges; required with `BOOKING_WRITES=enabled` (`tok_ok` on the demo engine) |

### Who the agent is

The operator picks one engine user per engine; no tool can change it
([ADR 0001](docs/adr/0001-task-shaped-tools-and-operator-chosen-identity.md)). What the agent sees
is what that user may see, enforced by the engine. Some of the demo users:

| Engine    | User                             | Role                   | The engine says                           |
| --------- | -------------------------------- | ---------------------- | ----------------------------------------- |
| Inventory | `carl@kestrel.example` (default) | clerk                  | Never sees costs; can't approve           |
| Inventory | `ava@kestrel.example`            | admin                  | Everything, incl. valuation and integrity |
| Inventory | `bram@brindlewood.example`       | admin, another company | Sees nothing of Kestrel                   |
| Booking   | `alex@bluefin.example` (default) | agency agent           | Sees the sell price; no net or margin     |
| Booking   | `maya@bluefin.example`           | agency manager         | Sees net, sell and margin                 |
| Booking   | `fiona@larkspur.example`         | hotel front desk       | No money fields at all                    |

To give an assistant different rights, run a second server entry with different users. Ask what
coffee beans are worth while it runs as Carl, and `check_stock` answers that costs are hidden for
his role; nothing in the server can switch it to Ava to find out.

## How AI is used in this repo

| Practice              | Where                                                                 | What it does                                                                                                                                                                                                     |
| --------------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shared rules          | [`AGENTS.md`](AGENTS.md)                                              | Commands, code map and rules for any coding agent (identity is configuration, stdout is the protocol, record fixtures, never call paid evals unasked)                                                            |
| Claude-specific rules | [`CLAUDE.md`](CLAUDE.md)                                              | Imports `AGENTS.md` with `@AGENTS.md`, so there is one source of truth, and adds notes on skills and hooks                                                                                                       |
| Custom skill          | [`.claude/skills/add-mcp-tool`](.claude/skills/add-mcp-tool/SKILL.md) | The step-by-step checklist an agent follows to add or change a tool, with a [reference](.claude/skills/add-mcp-tool/reference/write-tools.md) loaded only for write tools                                        |
| Hooks                 | [`.claude/settings.json`](.claude/settings.json)                      | After every edit: Prettier and ESLint on that file, errors sent back to the agent. Before it finishes: typecheck and tests, so it can't stop on a red build. `.env` files are off limits                         |
| Tool-design lint      | [`test/tool-design.test.ts`](test/tool-design.test.ts)                | Checks every tool as clients see it: `verb_noun` names, descriptions that start with a verb, a description on every input, no identity inputs, explicit annotations, an output schema, a README row              |
| Evals                 | [`evals/`](evals/run.ts)                                              | 26 cases (English and Persian, 6 where no tool should be called) checking that a model picks the right tool with the right arguments. `pnpm eval:dry` validates them in CI; `pnpm eval` runs them against Claude |
| Recorded fixtures     | [`test/fixtures`](test/fixtures/README.md)                            | Tests run against real responses recorded from the live demo, served by a fake that checks tokens like the engines do                                                                                            |
| Live smoke test       | [`scripts/smoke.ts`](scripts/smoke.ts)                                | Daily CI job: starts the built server over stdio, calls every tool on the live demo, checks the permissions held                                                                                                 |

Tool design rules: [docs/tool-design.md](docs/tool-design.md).

## Architecture

```mermaid
flowchart LR
  A["AI agent<br/>(Claude Desktop, Claude Code, any MCP client)"] -- "MCP over stdio" --> S["inventory-booking-mcp"]
  S -- "HTTPS as the configured user" --> I["Inventory engine API"]
  S -- "HTTPS as the configured user" --> B["Booking engine API"]
  I --> P[("PostgreSQL 17<br/>row-level security")]
  B --> P
```

- `src/engines/client.ts` logs in (passwordless demo login, or email and password), keeps the
  token in memory, logs in again once if the engine answers 401 (the demo resets nightly), and
  turns problem+json errors into messages a model can act on.
- Engine responses are parsed against schemas mirrored from the engines' contracts, so a contract
  change fails loudly instead of reaching the model half-understood.
- Built on the [MCP TypeScript SDK v2](https://github.com/modelcontextprotocol/typescript-sdk)
  and zod 4. Runtime dependencies: those two.

## Development

```bash
pnpm dev          # run from source on stdio
pnpm test         # tests: real MCP client, engines faked from recorded responses
pnpm check        # typecheck, lint, format, tests, eval dry run, build
pnpm eval         # tool-selection evals against Claude (needs ANTHROPIC_API_KEY)
pnpm build && pnpm smoke   # read-only smoke test against the live demo
pnpm --filter @inventory-booking/assistant check   # the booking assistant
```

CI runs `pnpm check` and the assistant's checks on every push, and builds the Docker image. It runs the evals when the repository has an
`ANTHROPIC_API_KEY` secret (`EVAL_MODEL` variable to pick the model) and uploads the results.

Opening the repo in Claude Code offers the server from [`.mcp.json`](.mcp.json), run from source,
so the agent can try the tools it is working on.

## Roadmap

- More write tools with the engines' safety rails: `reserve_stock` with a derived idempotency key,
  and `request_adjustment` that stays pending for a human approver.
- A real eval run of the booking assistant with published pass rates, cost and latency.
- Streamable HTTP transport and a hosted endpoint, so the server can be added as a remote connector.
- Warehouses and hotels as MCP resources.

## Author

Built and maintained by [Mehdi Rezaei](https://github.com/imehdi79).

## License

[MIT](LICENSE)
