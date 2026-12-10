# ADR 0001: Task-shaped tools, and the operator chooses who the agent is

Status: accepted, 2026-12-10

## Context

The two engines behind this server have about 30 HTTP endpoints each, and real permissions: a
warehouse clerk never sees costs, an agency agent sees sell prices but not net prices or margins,
and an organisation never sees another one's data (row-level security). Exposing them to a model
raises two questions: how many tools, and as whom.

Wrapping each endpoint as a tool would give the model 60 tools that need UUIDs from each other.
Models choose tools worse as the list grows, every description costs context on every request,
and a model that has to chain `list_warehouses` then `get_stock` makes more mistakes than one that
calls `check_stock(warehouse: "Rotterdam")`.

For identity, the tempting shortcut is a `user` or `role` input, so one server can "be" anyone.
Then the model, or a prompt injected into a document the model reads, picks its own privileges.

## Decision

1. Tools are shaped around user tasks. A tool resolves names to IDs, makes as many engine calls
   as the task needs, and returns one answer. The server stays at 15 tools or fewer.
2. The operator sets one engine user per engine in the environment. No tool input can change it,
   and the server never calls an engine as anyone else.
3. Permissions stay where they are enforced today: in the engines. The server passes results
   through without adding withheld fields, and reports whose permissions applied (`acting_as`).

## Consequences

- A model gets fewer, better tools; `test/tool-design.test.ts` keeps it that way.
- Least privilege is a deployment choice: give an assistant for sales staff the `sales` user and
  it can't move stock or see costs, whatever it is asked.
- Two users means two server configurations (for example two entries in the client config). That
  is deliberate.
- When an engine refuses an action, the model is told the user can't be switched, so it explains
  the refusal instead of looking for a way around it.
