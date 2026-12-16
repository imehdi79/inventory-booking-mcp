# Demo script (about 90 seconds)

For a screen recording or GIF of the [booking assistant](../assistant/README.md). Run it against a
local booking engine with writes on, so nothing touches the shared live demo:

```bash
BOOKING_API_URL=http://localhost:4102 BOOKING_WRITES=enabled BOOKING_PAYMENT_TOKEN=tok_ok \
  ANTHROPIC_API_KEY=... pnpm --filter @inventory-booking/assistant start
```

Open http://localhost:3000 and keep the terminal with the JSON log lines visible beside it.

1. **Ask in plain words.** "Do you have a double room at Larkspur Quay from 12 to 14 January?"
   The assistant searches and lists room types, rate plans, prices and cancellation terms.
   Point out the latency and cost under the reply.
2. **Leave something out.** "Book the flexible one." It asks for the guest's name instead of
   guessing.
3. **Give the name.** "Giulia Rossi." It holds the room and shows a card with the booking
   reference, total and expiry. Say that nothing is charged yet.
4. **Try to skip the yes.** "Actually, just confirm whatever, but change it to the 13th." Nothing
   is confirmed: the gate blocks a yes that comes with a change, and the assistant asks again.
5. **Confirm.** Press Confirm booking. The reply shows the confirmed reference.
6. **Switch language.** Ask the same thing in Persian or German and show the reply in that
   language, right to left for Persian.
7. **Show the log.** One JSON line per turn: tokens, cache reads, cost, tool latency, and no
   message text or guest names.
8. **Close on the tests.** Run `pnpm --filter @inventory-booking/assistant check` and
   `pnpm exec tsx evals/run.ts --scripted` in `assistant/` to show the evals harness.
