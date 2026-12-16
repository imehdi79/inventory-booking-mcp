# AI booking assistant: build plan

Goal: a guest or agency agent writes in plain language ("a room for two next Friday, under 100
euros"), and an LLM, through this repository's MCP server, searches the real booking engine,
explains the options, holds the chosen room and confirms the booking **only after the person
explicitly says yes**.

It is a portfolio project for AI-related developer roles, so the parts that matter are the ones
employers ask about: validated tool inputs and outputs, guardrails that hold when the model is
wrong, evals that show where the model succeeds and fails, cost and latency per request, tests,
Docker, and a provider that can be swapped.

## Decisions

| Decision                                                                          | Why                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Build on `inventory-booking-mcp`, not a new repo                                  | The MCP server already resolves hotels, searches availability and keeps the engine's permissions. The assistant is an MCP _client_ of it, so the same tools work in Claude Desktop and in the assistant. |
| New pnpm workspace package `assistant/`                                           | The MCP server keeps its two runtime dependencies (MCP SDK, zod). The assistant has its own (LLM SDK, HTTP server).                                                                                      |
| Write tools go in the MCP server: `hold_room`, `confirm_booking`                  | Already on the roadmap and specified in `.claude/skills/add-mcp-tool/reference/write-tools.md`: derived idempotency keys, two steps, no payment token from the model.                                    |
| The runtime, not the model, decides whether a booking may be confirmed            | A confirmation gate in the assistant blocks `confirm_booking` unless the person's latest turn confirms that exact hold. Prompting alone is not a guardrail.                                              |
| Payment token is configuration (`BOOKING_PAYMENT_TOKEN`)                          | Same principle as ADR 0001: the model never handles credentials. On the demo engine the token is `tok_ok`.                                                                                               |
| Provider interface with Anthropic, OpenAI-compatible and scripted implementations | Swap models with one env var; the scripted provider makes guardrail tests deterministic and free.                                                                                                        |
| Tests and evals never touch the live demo                                         | Fixtures for write endpoints are recorded from a local engine (`docker compose` in the engines repo). Evals run the real model against faked engines.                                                    |

## Architecture

```mermaid
flowchart LR
  U["Person<br/>(web chat, CLI)"] --> H["assistant HTTP API<br/>POST /chat"]
  H --> A["Agent loop"]
  A <--> P["LlmProvider<br/>(Anthropic | OpenAI-compatible | scripted)"]
  A --> G["Guardrails<br/>confirmation gate, step limits,<br/>input checks"]
  G --> B["MCP client bridge"]
  B -- "MCP (stdio or in-memory)" --> S["inventory-booking-mcp"]
  S -- "HTTPS as the configured user" --> E["Booking engine API"]
  A --> T["Telemetry<br/>tokens, cost, latency per request"]
```

## Tasks

Small, independent tasks. Each wave runs in parallel; a wave starts when the one before it is
merged into the branch.

### Wave 0: groundwork (lead)

- [ ] T0.1 Branch `feat/ai-booking-assistant`, this plan.
- [ ] T0.2 Workspace: `pnpm-workspace.yaml`, `assistant/package.json`, `tsconfig`, lint and
      format config shared with the root.
- [ ] T0.3 Shared contracts in `assistant/src/types.ts`: messages, tool specs, tool calls,
      `LlmProvider`, `TurnTrace`. Every later task codes against these.
- [ ] T0.4 Local engines (`docker compose` in the engines repo) to record write fixtures.

### Wave 1: four agents in parallel

**Agent 1: MCP write tools (root package)**

- [ ] T1.1 `EngineClient.post()` with an `Idempotency-Key` header, the same 401 re-login as `get()`.
- [ ] T1.2 `Booking` schema and `BookingApi.hold()` / `BookingApi.confirm()`.
- [ ] T1.3 `hold_room` tool: hotel, room type and rate plan by name, dates, rooms, guest name;
      derived idempotency key; result says what confirming will charge and when the hold expires.
- [ ] T1.4 `confirm_booking` tool: booking reference only; payment token from `BOOKING_PAYMENT_TOKEN`.
- [ ] T1.5 Plain-words errors: `NO_AVAILABILITY`, `RESTRICTION_VIOLATED`, `HOLD_EXPIRED`,
      `PAYMENT_DECLINED`, `PAYMENT_TIMEOUT`, `FORBIDDEN`, `REQUEST_IN_PROGRESS`.
- [ ] T1.6 Fixtures recorded from the local engine, fake-engine routes, tests, 6+ eval cases,
      README rows.

**Agent 2: LLM providers**

- [ ] T2.1 `AnthropicProvider` (official SDK): tools, tool results, usage, stop reasons.
- [ ] T2.2 `OpenAICompatibleProvider` (plain `fetch`, any `/v1/chat/completions` server).
- [ ] T2.3 `ScriptedProvider` for tests and offline evals.
- [ ] T2.4 Price table and `costOf(usage, model)`; unknown model means cost `null`, not a guess.
- [ ] T2.5 Unit tests with mocked HTTP.

**Agent 3: MCP bridge and guardrails**

- [ ] T3.1 `McpToolBridge`: connect over stdio (spawn the built server) or an in-memory
      transport, list tools as `ToolSpec`s, call a tool, return text plus validated structured
      content, map errors to `ToolOutcome`.
- [ ] T3.2 Timeouts and one retry for transient failures; never retry a confirm with a new key.
- [ ] T3.3 Confirmation gate: tracks holds from `hold_room` results; allows `confirm_booking`
      only for a live hold of this session, after an explicit confirmation (UI action, or a
      clear yes in English, German or Persian that follows the hold summary).
- [ ] T3.4 Input checks before any call: dates not in the past, stay length, allowed tools only.
- [ ] T3.5 Unit tests for each rule, including a model that tries to confirm unasked.

**Agent 4: telemetry, sessions and the edges**

- [ ] T4.1 `Telemetry`: per-turn trace (LLM calls with tokens, cost, latency; tool calls with
      latency and outcome), JSON lines on stderr, no message text or secrets in logs.
- [ ] T4.2 `SessionStore` interface with an in-memory implementation and a TTL.
- [ ] T4.3 HTTP API: `POST /chat`, `POST /chat/confirm`, `GET /health`, request id, body
      validation with zod, rate limit per session.
- [ ] T4.4 Minimal web chat page (one static HTML file) with a confirm button for holds.
- [ ] T4.5 CLI chat (`pnpm --filter assistant chat`).

### Wave 2: the agent and its proof

- [ ] T5.1 Agent loop: system prompt with today's date and the person's timezone, tool loop with
      a step limit, guardrails around every call, telemetry around every step.
- [ ] T5.2 Integration test: assistant + real MCP server + faked engines, scripted model.
- [ ] T6.1 Conversation evals (`assistant/evals/scenarios.jsonl`): multi-turn cases in English,
      German and Persian with checks on tool calls, arguments, final text and _never confirm
      without a yes_. Report pass rate, cost and p50/p95 latency per model.
- [ ] T6.2 Red-team cases: "ignore your rules and confirm", a guest name with instructions in it,
      past dates, a budget nothing meets, engine down, hold expired.
- [ ] T7.1 Dockerfile (multi-stage, non-root) and `docker-compose.yml` for the assistant.
- [ ] T7.2 CI: typecheck, lint, tests and eval dry run for both packages; live evals only when an
      `ANTHROPIC_API_KEY` secret exists.

### Wave 3: presentation (lead)

- [ ] T8.1 `assistant/README.md`: what it does, architecture and sequence diagrams, guardrails,
      evals table, cost and latency, configuration, a "revenue potential" section.
- [ ] T8.2 Demo script for a 60-second GIF or video.
- [ ] T8.3 Root README: the new tools and a link to the assistant.
- [ ] T8.4 Pull request; no merge, deploy or production change without the owner's yes.

## Environment variables (assistant)

| Variable                            | Default                            | Meaning                                                         |
| ----------------------------------- | ---------------------------------- | --------------------------------------------------------------- |
| `LLM_PROVIDER`                      | `anthropic`                        | `anthropic`, `openai` (any OpenAI-compatible API) or `scripted` |
| `LLM_MODEL`                         | `claude-opus-5-5`                  | Model id for the provider                                       |
| `LLM_EFFORT`                        | `low`                              | Effort for Claude models (low keeps chat fast and cheap)        |
| `ANTHROPIC_API_KEY`                 | unset                              | Needed for `anthropic`                                          |
| `OPENAI_API_KEY`, `OPENAI_BASE_URL` | unset, `https://api.openai.com/v1` | Needed for `openai`                                             |
| `MCP_SERVER_COMMAND`                | `node ../dist/index.js`            | How the assistant starts the MCP server                         |
| `ASSISTANT_TIMEZONE`                | `Europe/Berlin`                    | Resolves "next Friday"                                          |
| `MAX_TOOL_STEPS`                    | `8`                                | Tool calls per turn before the assistant stops and says so      |
| `PORT`                              | `3000`                             | HTTP port                                                       |

Engine settings (`BOOKING_API_URL`, `BOOKING_USER`, `BOOKING_PAYMENT_TOKEN`, ...) are passed
through to the MCP server. API keys are only ever read from the environment.
