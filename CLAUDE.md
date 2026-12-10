@AGENTS.md

## Claude Code

- **Skill:** `add-mcp-tool` (`.claude/skills/add-mcp-tool/`) is the checklist for adding or
  changing a tool. Use it for any change under `src/tools/`.
- **Hooks** (`.claude/settings.json`):
  - After each edit, the file is formatted with Prettier and linted with ESLint. Lint errors come
    back to you: fix them before moving on.
  - When you try to finish, typecheck and tests run if `src/`, `test/` or `evals/` changed. If they
    fail, you get the output and should fix it rather than stop.
- To try a tool, use `connect()` from `test/support/connect.ts` in a test, or `pnpm inspector`.
  Don't hand-write JSON-RPC.
- `.env` files are denied to you on purpose. Ask the user for a setting instead.
