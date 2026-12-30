import {
  bookedUnits,
  createSpendLedger,
  priceCalls,
  remainingUnits,
  reserveAttempt,
  settleAttempt,
  unitsToUsd,
  usdPerMillionToRateUnits,
  usdToUnits,
} from "ai-spending-guard";
import { test } from "node:test";
import assert from "node:assert/strict";

const r = usdPerMillionToRateUnits;
const card = {
  unit: "tenth-micro-usd",
  perMillion: {
    standard: {
      normalInput: r("1.25"),
      cacheWriteShort: r("1.5"),
      cacheWriteLong: r("2"),
      cacheRead: r("0.25"),
      output: r("4"),
    },
    longContext: {
      normalInput: r("2.5"),
      cacheWriteShort: r("3"),
      cacheWriteLong: r("4"),
      cacheRead: r("0.5"),
      output: r("8"),
    },
  },
  longContextThresholdInputTokens: 200_000,
};
const budgetCard = {
  ...card,
  perMillion: {
    standard: {
      normalInput: r("2"),
      cacheWriteShort: r("3"),
      cacheWriteLong: r("4"),
      cacheRead: r("0.5"),
      output: r("8"),
    },
    longContext: {
      normalInput: r("4"),
      cacheWriteShort: r("6"),
      cacheWriteLong: r("8"),
      cacheRead: r("1"),
      output: r("16"),
    },
  },
  longContextThresholdInputTokens: 2_000_000,
};

test("rate inputs use exact integer accounting units", () => {
  assert.equal(r("1.25"), 12_500_000);
  assert.equal(r("1.5"), 15_000_000);
  assert.equal(usdToUnits("12.34"), 123_400_000);
});

test("money output is exact decimal text", () => {
  assert.equal(unitsToUsd(340_000), "0.034");
  assert.equal(unitsToUsd(10_000_001), "1.0000001");
});

test("rates beyond the configured precision are rejected", () => {
  assert.throws(() => r("1.00000001"), /at-most-7-places/);
});

const syntheticCard = {
  ...card,
  perMillion: { standard: card.perMillion.standard, longContext: card.perMillion.standard },
  longContextThresholdInputTokens: 20_000_000,
};
const syntheticUsage = {
  inputTokens: 10_000,
  outputTokens: 2_000,
  inputBreakdown: {
    normalInput: 1_000,
    cacheWriteShort: 2_000,
    cacheWriteLong: 3_000,
    cacheRead: 4_000,
    complete: true,
  },
};
const categoryCost = priceCalls(syntheticCard, [syntheticUsage]).costUnits;
const allNormalCost = priceCalls(syntheticCard, [{
  inputTokens: 10_000,
  outputTokens: 2_000,
  inputBreakdown: {
    normalInput: 10_000,
    cacheWriteShort: 0,
    cacheWriteLong: 0,
    cacheRead: 0,
    complete: true,
  },
}]).costUnits;

test("fictional usage prices each input cache category separately", () => {
  assert.equal(unitsToUsd(categoryCost), "0.01925");
});

test("fictional usage changes when input is treated as ordinary input", () => {
  assert.equal(unitsToUsd(allNormalCost), "0.0205");
  assert.notEqual(allNormalCost, categoryCost);
});

test("ordinary input, cache writes, cache reads and output all contribute to price", () => {
  const result = priceCalls(card, [{
    inputTokens: 4_000,
    outputTokens: 1_000,
    inputBreakdown: {
      normalInput: 1_000,
      cacheWriteShort: 1_000,
      cacheWriteLong: 1_000,
      cacheRead: 1_000,
      complete: true,
    },
  }]);
  assert.equal(unitsToUsd(result.costUnits), "0.009");
});

test("unknown input uses the highest input rate and records uncertainty", () => {
  const result = priceCalls(card, [{ inputTokens: 100_000, outputTokens: 0 }]);
  assert.equal(unitsToUsd(result.costUnits), "0.2");
  assert.ok(result.uncertainty.includes("input-breakdown-unknown"));
  assert.equal(result.calls[0].unknownInput, 100_000);
});

test("long-context pricing is selected per call, not across an aggregate", () => {
  const normalCall = {
    inputTokens: 120_000,
    outputTokens: 0,
    inputBreakdown: {
      normalInput: 120_000,
      cacheWriteShort: 0,
      cacheWriteLong: 0,
      cacheRead: 0,
      complete: true,
    },
  };
  const twoNormalCalls = priceCalls(card, [normalCall, normalCall]);
  const oneLongCall = priceCalls(card, [{
    inputTokens: 240_000,
    outputTokens: 0,
    inputBreakdown: {
      normalInput: 240_000,
      cacheWriteShort: 0,
      cacheWriteLong: 0,
      cacheRead: 0,
      complete: true,
    },
  }]);
  assert.equal(unitsToUsd(twoNormalCalls.costUnits), "0.3");
  assert.equal(unitsToUsd(oneLongCall.costUnits), "0.6");
  assert.equal(oneLongCall.calls[0].longContext, true);
});

const oneDollar = usdToUnits("1");
const fullDollarBound = [{
  inputTokens: 500_000,
  outputTokens: 0,
  inputBreakdown: {
    normalInput: 500_000,
    cacheWriteShort: 0,
    cacheWriteLong: 0,
    cacheRead: 0,
    complete: true,
  },
}];

test("the full worst-case reserve is booked before provider work", () => {
  const ledger = createSpendLedger(oneDollar, budgetCard);
  const transition = reserveAttempt(ledger, "try-1", fullDollarBound);
  assert.equal(transition.ok, true);
  assert.equal(transition.price?.costUnits, oneDollar);
  assert.equal(remainingUnits(transition.ledger), 0);
});

test("duplicate attempt IDs are rejected without changing the ledger", () => {
  const reserved = reserveAttempt(createSpendLedger(oneDollar, budgetCard), "try-1", fullDollarBound);
  const duplicate = reserveAttempt(reserved.ledger, "try-1", [{ inputTokens: 1, outputTokens: 0 }]);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, "duplicate-attempt-id");
  assert.equal(duplicate.ledger.attempts.length, 1);
});

test("unknown outcomes hold the full reserve instead of becoming zero usage", () => {
  const reserved = reserveAttempt(createSpendLedger(oneDollar, budgetCard), "try-1", fullDollarBound);
  const held = settleAttempt(reserved.ledger, "try-1", { kind: "unknown" });
  assert.equal(held.ok, false);
  assert.equal(held.ledger.attempts[0].status, "held");
  assert.equal(bookedUnits(held.ledger), oneDollar);
  assert.equal(remainingUnits(held.ledger), 0);
});

test("malformed observed usage holds the entire reserve", () => {
  const reserved = reserveAttempt(createSpendLedger(usdToUnits("1.5"), budgetCard), "malformed-1", fullDollarBound);
  const held = settleAttempt(reserved.ledger, "malformed-1", {
    kind: "known",
    calls: [{ inputTokens: "500000", outputTokens: 0 }],
  });
  assert.equal(held.ok, false);
  assert.equal(held.reason, "malformed-outcome-held");
  assert.equal(bookedUnits(held.ledger), oneDollar);
});

test("valid bounded usage settles and releases only unused reserve", () => {
  const reserved = reserveAttempt(createSpendLedger(usdToUnits("1.5"), budgetCard), "settle-1", fullDollarBound);
  const settled = settleAttempt(reserved.ledger, "settle-1", {
    kind: "known",
    calls: [{
      inputTokens: 250_000,
      outputTokens: 0,
      inputBreakdown: {
        normalInput: 250_000,
        cacheWriteShort: 0,
        cacheWriteLong: 0,
        cacheRead: 0,
        complete: true,
      },
    }],
  });
  assert.equal(settled.ok, true);
  assert.equal(settled.ledger.attempts[0].status, "settled");
  assert.equal(unitsToUsd(bookedUnits(settled.ledger)), "0.5");
  assert.equal(unitsToUsd(remainingUnits(settled.ledger)), "1");
});

test("an incomplete observed breakdown books its conservative upper bound", () => {
  const reserved = reserveAttempt(createSpendLedger(oneDollar, card), "unknown-split", [{ inputTokens: 100_000, outputTokens: 0 }]);
  const settled = settleAttempt(reserved.ledger, "unknown-split", {
    kind: "known",
    calls: [{ inputTokens: 80_000, outputTokens: 0 }],
  });
  assert.equal(settled.ok, true);
  assert.ok(settled.price?.uncertainty.includes("input-breakdown-unknown"));
  assert.equal(unitsToUsd(bookedUnits(settled.ledger)), "0.16");
});

test("attempts whose full reserve exceeds the cap are rejected", () => {
  const tooSmall = createSpendLedger(usdToUnits("0.99"), budgetCard);
  const rejected = reserveAttempt(tooSmall, "too-expensive", fullDollarBound);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "budget-exceeded");
  assert.equal(rejected.ledger.attempts.length, 0);
});

test("all open reservations count against the same cap", () => {
  const base = createSpendLedger(oneDollar, budgetCard);
  const first = reserveAttempt(base, "open-1", [{
    inputTokens: 100_000,
    outputTokens: 0,
    inputBreakdown: {
      normalInput: 100_000,
      cacheWriteShort: 0,
      cacheWriteLong: 0,
      cacheRead: 0,
      complete: true,
    },
  }]);
  const second = reserveAttempt(first.ledger, "open-2", [{
    inputTokens: 400_000,
    outputTokens: 0,
    inputBreakdown: {
      normalInput: 400_000,
      cacheWriteShort: 0,
      cacheWriteLong: 0,
      cacheRead: 0,
      complete: true,
    },
  }]);
  const third = reserveAttempt(second.ledger, "open-3", [{ inputTokens: 1, outputTokens: 0 }]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(third.ok, false);
  assert.equal(third.reason, "budget-exceeded");
  assert.equal(bookedUnits(second.ledger), oneDollar);
});

test("sparse or malformed token bounds fail closed", () => {
  const sparseBounds = [];
  sparseBounds.length = 1;
  const rejected = reserveAttempt(createSpendLedger(oneDollar, budgetCard), "sparse-1", sparseBounds);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "invalid-token-counts");
  assert.equal(rejected.ledger.attempts.length, 0);
});

test("observed over-cap usage records liability and blocks later attempts", () => {
  const reserved = reserveAttempt(createSpendLedger(oneDollar, budgetCard), "breach-1", [{
    inputTokens: 100_000,
    outputTokens: 0,
    inputBreakdown: {
      normalInput: 100_000,
      cacheWriteShort: 0,
      cacheWriteLong: 0,
      cacheRead: 0,
      complete: true,
    },
  }]);
  const breach = settleAttempt(reserved.ledger, "breach-1", {
    kind: "known",
    calls: [{
      inputTokens: 600_000,
      outputTokens: 0,
      inputBreakdown: {
        normalInput: 600_000,
        cacheWriteShort: 0,
        cacheWriteLong: 0,
        cacheRead: 0,
        complete: true,
      },
    }],
  });
  const afterBreach = reserveAttempt(breach.ledger, "after-breach", [{ inputTokens: 1, outputTokens: 0 }]);
  assert.equal(breach.ok, false);
  assert.equal(breach.reason, "actual-over-cap");
  assert.equal(breach.ledger.blocked, true);
  assert.ok(bookedUnits(breach.ledger) > oneDollar);
  assert.equal(afterBreach.ok, false);
  assert.equal(afterBreach.reason, "actual-over-cap");
});

test("unrepresentable observed cost blocks instead of releasing the reserve", () => {
  const reserved = reserveAttempt(createSpendLedger(oneDollar, budgetCard), "overflow-1", [{ inputTokens: 0, outputTokens: 0 }]);
  const overflow = settleAttempt(reserved.ledger, "overflow-1", {
    kind: "known",
    calls: [{ inputTokens: 0, outputTokens: Number.MAX_SAFE_INTEGER }],
  });
  assert.equal(overflow.ok, false);
  assert.equal(overflow.reason, "actual-over-cap-cost-out-of-range");
  assert.equal(overflow.ledger.blocked, true);
  assert.equal(bookedUnits(overflow.ledger), oneDollar);
});
