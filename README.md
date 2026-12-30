# AI Spending Guard

Reserve money for an AI request before sending it. After the request finishes, settle the actual cost and release the unused amount. If usage is unknown, keep the reservation in place.

The TypeScript library runs locally with zero runtime dependencies. Your application supplies prices, stores the ledger and decides when to call a provider.

## Try the $5 demo

In an empty folder with Node.js 22.18 or newer, run these two commands. The [demo](examples/demo.mjs) uses fictional prices and simulated requests. You can run it without an API key.

```sh
npm install ai-spending-guard
node node_modules/ai-spending-guard/examples/demo.mjs
```

```text
Reserved: $0.15
Settled: $0.04
Remaining: $4.96
Oversized reservation blocked: true
```

The first request reserves 15¢ and costs 4¢, so the guard releases 11¢. The next request would exceed the remaining $4.96. The guard returns `budget-exceeded` before the app sends it.

If you’re trying this in an agent or batch job, [share an example](https://github.com/Enrilefty/ai-spending-guard/issues/new) of where you’d need help. A small synthetic example with token counts, rates and the result you expected is enough.

## Build from source

Requires Node.js 22.18 or newer and npm.

~~~sh
git clone https://github.com/Enrilefty/ai-spending-guard.git
cd ai-spending-guard
npm ci
npm test
npm run demo
npm pack --dry-run
~~~

## Public API

The package exports these functions and types from its root entry point:

- createSpendLedger
- priceCalls
- reserveAttempt
- settleAttempt
- bookedUnits and remainingUnits
- usdPerMillionToRateUnits, usdToUnits and unitsToUsd
- BenchmarkRateCard, CallTokens, InputBreakdown, SpendLedger, SpendAttempt, PriceResult, LedgerTransition and related types

The ledger stores money in units of $0.0000001. Use `usdToUnits("5")` for a $5 cap and `usdPerMillionToRateUnits("2")` for a rate of $2 per million tokens. Input and output tokens are priced separately. Input may be divided into ordinary input, short cache writes, long cache writes and cache reads. Each call selects its own context tier.

If an input breakdown is missing, the calculator charges the unknown input at the highest configured input rate and reports uncertainty. Every call rounds up independently to the configured accounting unit.

## Budget flow

1. Make a unique attempt ID and provide the maximum input and output token counts for every provider call.
2. Call reserveAttempt and persist the returned ledger atomically. Start provider work only if the returned transition is successful and the reservation is durably saved.
3. After the provider finishes, call settleAttempt with exact observed token counts and persist the returned ledger atomically.
4. If the result is unknown or malformed, the full reserve stays held. If observed usage exceeds its bounds or cap, the ledger is blocked.

This example reserves a request with an unknown input breakdown. The guard uses the highest input rate for that tier.

~~~js
import { createSpendLedger, reserveAttempt, usdPerMillionToRateUnits, usdToUnits } from "ai-spending-guard";

const rate = usdPerMillionToRateUnits;
const standard = {
  normalInput: rate("0.5"),
  cacheWriteShort: rate("0.65"),
  cacheWriteLong: rate("0.8"),
  cacheRead: rate("0.1"),
  output: rate("2"),
};
const ledger = createSpendLedger(usdToUnits("5"), {
  unit: "tenth-micro-usd",
  perMillion: { standard, longContext: standard },
  longContextThresholdInputTokens: 200_000,
});
const reservation = reserveAttempt(ledger, "job-42", [{
  inputTokens: 100_000,
  outputTokens: 10_000
}]);

if (reservation.ok) {
  await saveLedgerAtomically(reservation.ledger);
  // Only now may the caller start its provider request.
}
~~~

The caller owns persistence, transactions and serialization. If multiple workers can change the same budget, serialize reserve and settle operations through a single queue, lock, transaction or compare-and-swap. Otherwise two callers can reserve from a stale ledger. Persist every successful transition before relying on it. Reuse stable unique attempt IDs to prevent duplicate attempts.

## Limits

- The configured rate card is supplied by the caller. It is not a live provider price feed.
- Accuracy depends on complete provider token counts and correct cache-category mapping.
- The module has no database, distributed lock, provider cancellation or automatic release flow for a held unknown outcome.
- It does not account for fees, credits, taxes, discounts, currency conversion or billing adjustments.
- The cap governs this ledger only. It cannot prevent a caller from skipping the reservation step or starting work before persistence succeeds.

## License

[MIT](LICENSE)
