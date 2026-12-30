import {
  createSpendLedger,
  remainingUnits,
  reserveAttempt,
  settleAttempt,
  unitsToUsd,
  usdPerMillionToRateUnits,
  usdToUnits,
} from "ai-spending-guard";

const r = usdPerMillionToRateUnits;
const rateCard = {
  unit: "tenth-micro-usd",
  perMillion: {
    standard: {
      normalInput: r("0.5"),
      cacheWriteShort: r("0.65"),
      cacheWriteLong: r("0.8"),
      cacheRead: r("0.1"),
      output: r("2"),
    },
    longContext: {
      normalInput: r("0.75"),
      cacheWriteShort: r("0.9"),
      cacheWriteLong: r("1.1"),
      cacheRead: r("0.15"),
      output: r("3"),
    },
  },
  longContextThresholdInputTokens: 200_000,
};

let ledger = createSpendLedger(usdToUnits("5"), rateCard);
const reserve = reserveAttempt(ledger, "simulated-call-1", [{
  inputTokens: 100_000,
  outputTokens: 50_000,
  inputBreakdown: {
    normalInput: 100_000,
    cacheWriteShort: 0,
    cacheWriteLong: 0,
    cacheRead: 0,
    complete: true,
  },
}]);

if (!reserve.ok) throw new Error("The fictional demo call should fit the $5 budget.");
ledger = reserve.ledger;
console.log("Reserved: $" + unitsToUsd(reserve.price.costUnits));

const settlement = settleAttempt(ledger, "simulated-call-1", {
  kind: "known",
  calls: [{
    inputTokens: 40_000,
    outputTokens: 10_000,
    inputBreakdown: {
      normalInput: 40_000,
      cacheWriteShort: 0,
      cacheWriteLong: 0,
      cacheRead: 0,
      complete: true,
    },
  }],
});
if (!settlement.ok) throw new Error("The fictional demo outcome should settle.");
ledger = settlement.ledger;
console.log("Settled: $" + unitsToUsd(settlement.price.costUnits));
console.log("Remaining: $" + unitsToUsd(remainingUnits(ledger)));

const tooLarge = reserveAttempt(ledger, "simulated-call-too-large", [{
  inputTokens: 10_000_000,
  outputTokens: 1_000_000,
}]);
console.log("Oversized reservation blocked: " + (!tooLarge.ok && tooLarge.reason === "budget-exceeded"));
