# AGENTS.md

Instructions for AI coding agents working on this repository. Claude Code reads them through
`CLAUDE.md`; other agents read this file directly. Humans: start with `README.md`.

## What this is

An MCP server (TypeScript, MCP SDK v2, stdio) that exposes two engines from
[imehdi79/inventory-booking-engines](https://github.com/imehdi79/inventory-booking-engines) to AI
agents as task-shaped tools: the ERP inventory engine (`check_stock`) and the hotel booking
engine (`search_availability`). By default it talks to the public live demo
(`inventory-api.mehdify.com`, `booking-api.mehdify.com`), whose data resets nightly at 03:00 UTC.

## Commands

| Command                    | What it does                                                                            |
| -------------------------- | --------------------------------------------------------------------------------------- |
| `pnpm install`             | Install (pnpm 10, Node 22+)                                                             |
| `pnpm dev`                 | Run the server from source on stdio                                                     |
| `pnpm test`                | Unit tests: a real MCP client against the server, engines faked from recorded responses |
| `pnpm check`               | Typecheck, lint, format check, tests, eval dry run, build. **Run before you finish.**   |
| `pnpm eval:dry`            | Validate `evals/cases.jsonl` against the tool schemas (free, no network)                |
| `pnpm eval`                | Run the evals against the Claude API. Costs money: only when asked                      |
| `pnpm build && pnpm smoke` | Read-only smoke test of the built server against the live demo                          |
| `pnpm inspector`           | Open the built server in the MCP Inspector                                              |

## Map

- `src/index.ts`: stdio entry point. `src/server.ts`: McpServer, server instructions, wiring.
- `src/config.ts`: environment settings (engine URLs, which user, timeout, whether the booking
  write tools are on and the payment token they charge).
- `src/engines/client.ts`: HTTP client per engine: demo or password login, token cache, one
  re-login on 401, problem+json to `EngineError`. `src/engines/schemas.ts`: response schemas
  mirrored from the engines' `@repo/contracts`. `inventory.ts`, `booking.ts`: endpoint wrappers.
- `src/tools/`: one file per tool, `define.ts` (the `ToolDefinition` shape), `index.ts` (registry).
- `test/support/`: `connect.ts` (in-memory MCP client and server), `fake-engines.ts` (both engines
  served from `test/fixtures/live-*/`, booking writes from `test/fixtures/local-*/`). `test/tool-design.test.ts`: the tool design rules.
- `evals/`: `cases.jsonl` and `run.ts`. `scripts/smoke.ts`: live smoke test (read-only).
  `scripts/record-write-fixtures.ts`: records the booking write fixtures from a local engine.
- `docs/tool-design.md`: how tools are shaped. `docs/adr/`: decisions.

## Rules

- **stdout is the protocol.** Never write to stdout from `src/`; use `console.error` for
  diagnostics. ESLint enforces it.
- **Tools follow `docs/tool-design.md`.** To add or change a tool, use the `add-mcp-tool` skill
  in `.claude/skills/add-mcp-tool/SKILL.md` (Agent Skills format; read it directly if your agent
  does not load skills).
- **Identity is configuration.** Never add a tool input that selects a user, role, tenant, token or
  password, and never call an engine as anyone but the configured user. See ADR 0001.
- **Don't widen what the engine returns.** Parse every engine response with a schema in
  `src/engines/schemas.ts`; restricted fields (costs, prices, margins) stay optional and are passed
  through, never filled in.
- **Tests never touch the network.** Use `test/support/fake-engines.ts`. Fixtures are recorded from
  the live demo or a local engine, never hand-written (the 401 body, derived from the engines' error
  catalogue, is the documented exception). Don't edit recorded fixtures by hand.
- **Errors are for the model.** Throw `ToolInputError` (bad input, with the valid options) or let
  `EngineError` through. Messages say what happened and what to try, and never contain a token.
- **Every tool ships with** tests through the MCP client, at least 3 eval cases, and a row in the
  README tools table.
- **Code style:** TypeScript strict, ESM with `.js` import suffixes, zod 4, no `any`, named exports
  only, small pure helpers in `src/format.ts`. Prettier and ESLint configs are in the repo.
- **Dependencies:** the runtime is the MCP SDK and zod. Ask before adding a runtime dependency.
- **The live demo is shared.** Don't call its write endpoints except through a tool built for that,
  and prefer a local engine (`docker compose` in the engines repo) while developing write tools.
- **Secrets:** never commit `.env` files or print `ANTHROPIC_API_KEY`.

## Definition of done

`pnpm check` passes. If behaviour or configuration changed, `README.md` says so. A new or changed
tool has tests, eval cases and its README row.
