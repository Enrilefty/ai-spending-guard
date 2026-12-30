/**
 * Pure, integer-only accounting for a prospective benchmark. This module does
 * not read configuration, persist events, or contact a provider. Its caller
 * must serialize reserve/settle transitions before persisting their results.
 * Rates are in tenths of a microdollar per million tokens (1 USD = 10,000,000
 * units). No discounts or credits are applied.
 */

const RATE_DENOMINATOR = 1_000_000n;
const UNITS_PER_USD = 10_000_000n;

export type InputKind = "normalInput" | "cacheWriteShort" | "cacheWriteLong" | "cacheRead";

export interface TokenRates {
  normalInput: number;
  cacheWriteShort: number;
  cacheWriteLong: number;
  cacheRead: number;
  output: number;
}

export interface BenchmarkRateCard {
  unit: "tenth-micro-usd";
  /** Rates per million tokens, all integer tenths of a microdollar. */
  perMillion: {
    standard: TokenRates;
    longContext: TokenRates;
  };
  /** Long-context pricing is selected separately for each call at this input-token count. */
  longContextThresholdInputTokens: number;
}

export interface InputBreakdown {
  normalInput: number;
  cacheWriteShort: number;
  cacheWriteLong: number;
  cacheRead: number;
  /** false leaves any unassigned input tokens conservatively priced at the highest input rate. */
  complete: boolean;
}

/** inputTokens/outputTokens are upper bounds when used for reserve; exact counts when settled. */
export interface CallTokens {
  inputTokens: number;
  outputTokens: number;
  inputBreakdown?: InputBreakdown;
}

export interface PricedCall {
  callIndex: number;
  longContext: boolean;
  inputTokens: number;
  outputTokens: number;
  normalInput: number;
  cacheWriteShort: number;
  cacheWriteLong: number;
  cacheRead: number;
  unknownInput: number;
  costUnits: number;
  uncertainty: string[];
}

export interface PriceResult {
  costUnits: number;
  calls: PricedCall[];
  uncertainty: string[];
}

export type AttemptStatus = "reserved" | "settled" | "held";

export interface SpendAttempt {
  id: string;
  status: AttemptStatus;
  /** Original conservative reserve. Kept for audit even after settlement. */
  reservedUnits: number;
  /** Current spend/hold liability included in the cap check. */
  bookedUnits: number;
  bounds: CallTokens[];
  /** Rate snapshot used to reserve and later settle this attempt. */
  rateCard: BenchmarkRateCard;
  actualUnits?: number;
  uncertainty: string[];
}

export interface SpendLedger {
  capUnits: number;
  rateCard: BenchmarkRateCard;
  attempts: SpendAttempt[];
  blocked: boolean;
  blockReason?: string;
}

export interface LedgerTransition {
  ok: boolean;
  reason?: string;
  ledger: SpendLedger;
  price?: PriceResult;
}

function safeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validRateCard(card: BenchmarkRateCard): boolean {
  if (!card || card.unit !== "tenth-micro-usd" || !safeNonNegativeInteger(card.longContextThresholdInputTokens) || card.longContextThresholdInputTokens === 0) return false;
  for (const tier of [card.perMillion?.standard, card.perMillion?.longContext]) {
    if (!tier) return false;
    for (const key of ["normalInput", "cacheWriteShort", "cacheWriteLong", "cacheRead", "output"] as const) {
      if (!safeNonNegativeInteger(tier[key])) return false;
    }
  }
  return true;
}

function inputBreakdownFor(call: CallTokens): { values: Record<InputKind, number>; unknown: number; uncertainty: string[] } | null {
  if (!call || typeof call !== "object") return null;
  if (!safeNonNegativeInteger(call.inputTokens) || !safeNonNegativeInteger(call.outputTokens)) return null;
  if (call.inputBreakdown === undefined) {
    return {
      values: { normalInput: 0, cacheWriteShort: 0, cacheWriteLong: 0, cacheRead: 0 },
      unknown: call.inputTokens,
      uncertainty: call.inputTokens ? ["input-breakdown-unknown"] : [],
    };
  }
  const b = call.inputBreakdown;
  if (!b || typeof b !== "object") return null;
  if (typeof b.complete !== "boolean") return null;
  const values = {
    normalInput: b.normalInput,
    cacheWriteShort: b.cacheWriteShort,
    cacheWriteLong: b.cacheWriteLong,
    cacheRead: b.cacheRead,
  };
  for (const n of Object.values(values)) if (!safeNonNegativeInteger(n)) return null;
  const assigned = Object.values(values).reduce((sum, n) => sum + n, 0);
  if (!Number.isSafeInteger(assigned) || assigned > call.inputTokens) return null;
  if (b.complete && assigned !== call.inputTokens) return null;
  const unknown = call.inputTokens - assigned;
  return {
    values,
    unknown,
    uncertainty: unknown ? ["input-breakdown-upper-bound"] : [],
  };
}

/** Price each call with its own context tier and round up to the configured accounting unit. */
export function priceCalls(rateCard: BenchmarkRateCard, calls: readonly CallTokens[]): PriceResult {
  if (!validRateCard(rateCard)) throw new Error("invalid-rate-card");
  if (!Array.isArray(calls)) throw new Error("invalid-calls");
  let total = 0n;
  const priced: PricedCall[] = [];
  const allUncertainty = new Set<string>();
  for (let callIndex = 0; callIndex < calls.length; callIndex++) {
    const call = calls[callIndex];
    const split = inputBreakdownFor(call);
    if (!split) throw new Error("invalid-token-counts");
    const longContext = call.inputTokens >= rateCard.longContextThresholdInputTokens;
    const rates = longContext ? rateCard.perMillion.longContext : rateCard.perMillion.standard;
    const highestInputRate = Math.max(rates.normalInput, rates.cacheWriteShort, rates.cacheWriteLong, rates.cacheRead);
    const numerator =
      BigInt(split.values.normalInput) * BigInt(rates.normalInput) +
      BigInt(split.values.cacheWriteShort) * BigInt(rates.cacheWriteShort) +
      BigInt(split.values.cacheWriteLong) * BigInt(rates.cacheWriteLong) +
      BigInt(split.values.cacheRead) * BigInt(rates.cacheRead) +
      BigInt(split.unknown) * BigInt(highestInputRate) +
      BigInt(call.outputTokens) * BigInt(rates.output);
    const cost = (numerator + RATE_DENOMINATOR - 1n) / RATE_DENOMINATOR;
    if (cost > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("cost-out-of-range");
    total += cost;
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("cost-out-of-range");
    const uncertainty = [...split.uncertainty];
    for (const item of uncertainty) allUncertainty.add(item);
    priced.push({
      callIndex,
      longContext,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      ...split.values,
      unknownInput: split.unknown,
      costUnits: Number(cost),
      uncertainty,
    });
  }
  return { costUnits: Number(total), calls: priced, uncertainty: [...allUncertainty] };
}

function decimalUsdToUnits(value: string): number {
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,7}))?$/.exec(value);
  if (!match) throw new Error("usd-must-be-nonnegative-decimal-with-at-most-7-places");
  const whole = BigInt(match[1]);
  const fraction = BigInt((match[2] ?? "").padEnd(7, "0") || "0");
  const units = whole * UNITS_PER_USD + fraction;
  if (units > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("rate-out-of-range");
  return Number(units);
}

/** Convert exact USD-per-million text to integer 0.1-microdollar-per-million units. */
export function usdPerMillionToRateUnits(value: string): number {
  return decimalUsdToUnits(value);
}

/** Convert an exact USD cap to integer 0.1-microdollar units. */
export function usdToUnits(value: string): number {
  return decimalUsdToUnits(value);
}

/** Convert integer accounting units to an exact decimal string without floating point. */
export function unitsToUsd(units: number): string {
  if (!safeNonNegativeInteger(units)) throw new Error("invalid-accounting-units");
  const value = BigInt(units);
  const whole = value / UNITS_PER_USD;
  const remainder = (value % UNITS_PER_USD).toString().padStart(7, "0").replace(/0+$/, "");
  return remainder ? `${whole}.${remainder}` : whole.toString();
}

export function createSpendLedger(capUnits: number, rateCard: BenchmarkRateCard): SpendLedger {
  if (!safeNonNegativeInteger(capUnits)) throw new Error("invalid-cap");
  if (!validRateCard(rateCard)) throw new Error("invalid-rate-card");
  return {
    capUnits,
    rateCard: structuredClone(rateCard),
    attempts: [],
    blocked: false,
  };
}

export function bookedUnits(ledger: SpendLedger): number {
  let total = 0n;
  for (const attempt of ledger.attempts) {
    if (!safeNonNegativeInteger(attempt.bookedUnits)) throw new Error("ledger-out-of-range");
    total += BigInt(attempt.bookedUnits);
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("ledger-out-of-range");
  }
  return Number(total);
}

export function remainingUnits(ledger: SpendLedger): number {
  return Math.max(0, ledger.capUnits - bookedUnits(ledger));
}

function cloneLedger(ledger: SpendLedger): SpendLedger {
  return structuredClone(ledger);
}

function validLedger(ledger: SpendLedger): boolean {
  try {
    if (!ledger || typeof ledger !== "object" || !safeNonNegativeInteger(ledger.capUnits) || !validRateCard(ledger.rateCard) ||
      !Array.isArray(ledger.attempts) || typeof ledger.blocked !== "boolean") return false;
    if (ledger.blocked && (typeof ledger.blockReason !== "string" || !ledger.blockReason)) return false;
    const ids = new Set<string>();
    for (const attempt of ledger.attempts) {
      if (!attempt || !validAttemptId(attempt.id) || ids.has(attempt.id) ||
        !["reserved", "settled", "held"].includes(attempt.status) ||
        !safeNonNegativeInteger(attempt.reservedUnits) || !safeNonNegativeInteger(attempt.bookedUnits) ||
        !Array.isArray(attempt.bounds) || !validRateCard(attempt.rateCard) || !Array.isArray(attempt.uncertainty)) return false;
      ids.add(attempt.id);
      if (priceCalls(attempt.rateCard, attempt.bounds).costUnits !== attempt.reservedUnits) return false;
      if (attempt.status === "reserved" && (attempt.bookedUnits !== attempt.reservedUnits || attempt.actualUnits !== undefined)) return false;
      if (attempt.status === "settled" && (!safeNonNegativeInteger(attempt.actualUnits) || attempt.bookedUnits !== attempt.actualUnits || attempt.actualUnits > attempt.reservedUnits)) return false;
      if (attempt.status === "held" && (attempt.bookedUnits < attempt.reservedUnits ||
        (attempt.actualUnits !== undefined && (!safeNonNegativeInteger(attempt.actualUnits) || attempt.actualUnits > attempt.bookedUnits)))) return false;
    }
    const total = bookedUnits(ledger);
    return total <= ledger.capUnits || ledger.blocked;
  } catch {
    return false;
  }
}

function validAttemptId(id: unknown): id is string {
  return typeof id === "string" && id.length >= 1 && id.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(id);
}

/** Reserve the full worst-case price before a caller may initiate its provider calls. */
export function reserveAttempt(ledger: SpendLedger, id: string, bounds: readonly CallTokens[]): LedgerTransition {
  if (!validLedger(ledger)) return { ok: false, reason: "invalid-ledger", ledger };
  if (ledger.blocked) return { ok: false, reason: ledger.blockReason ?? "ledger-blocked", ledger };
  if (!validAttemptId(id)) return { ok: false, reason: "invalid-attempt-id", ledger };
  if (ledger.attempts.some((attempt) => attempt.id === id)) return { ok: false, reason: "duplicate-attempt-id", ledger };
  let price: PriceResult;
  try { price = priceCalls(ledger.rateCard, bounds); }
  catch (error) { return { ok: false, reason: error instanceof Error ? error.message : "invalid-bounds", ledger }; }
  const used = bookedUnits(ledger);
  if (price.costUnits > ledger.capUnits - used) return { ok: false, reason: "budget-exceeded", ledger, price };
  const next = cloneLedger(ledger);
  next.attempts.push({
    id,
    status: "reserved",
    reservedUnits: price.costUnits,
    bookedUnits: price.costUnits,
    bounds: structuredClone(bounds as CallTokens[]),
    rateCard: structuredClone(ledger.rateCard),
    uncertainty: [...price.uncertainty],
  });
  return { ok: true, ledger: next, price };
}

function holdAttempt(ledger: SpendLedger, attemptIndex: number, reason: string): LedgerTransition {
  const next = cloneLedger(ledger);
  const attempt = next.attempts[attemptIndex];
  attempt.status = "held";
  attempt.bookedUnits = attempt.reservedUnits;
  attempt.uncertainty = [...new Set([...attempt.uncertainty, reason])];
  return { ok: false, reason, ledger: next };
}

/**
 * Settle only a well-formed, bounded observed outcome. Unknown or malformed
 * outcomes keep the entire reservation booked; callers must not treat them as
 * zero usage. If the provider exceeded the bound/cap, the ledger is blocked.
 */
export function settleAttempt(ledger: SpendLedger, id: string, outcome: unknown): LedgerTransition {
  if (!validLedger(ledger)) return { ok: false, reason: "invalid-ledger", ledger };
  const index = ledger.attempts.findIndex((attempt) => attempt.id === id);
  if (index < 0) return { ok: false, reason: "attempt-not-found", ledger };
  const attempt = ledger.attempts[index];
  if (attempt.status !== "reserved") return { ok: false, reason: "attempt-not-open", ledger };
  if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) return holdAttempt(ledger, index, "malformed-outcome-held");
  const record = outcome as { kind?: unknown; calls?: unknown };
  if (record.kind === "unknown") return holdAttempt(ledger, index, "unknown-outcome-held");
  if (record.kind !== "known" || !Array.isArray(record.calls)) return holdAttempt(ledger, index, "malformed-outcome-held");

  let price: PriceResult;
  try { price = priceCalls(attempt.rateCard, record.calls as CallTokens[]); }
  catch (error) {
    if (error instanceof Error && error.message === "cost-out-of-range") {
      const next = cloneLedger(ledger);
      const failed = next.attempts[index];
      failed.status = "held";
      failed.bookedUnits = Math.max(failed.reservedUnits, ledger.capUnits);
      failed.uncertainty = [...new Set([...failed.uncertainty, "actual-cost-out-of-range"])];
      next.blocked = true;
      next.blockReason = "actual-over-cap-cost-out-of-range";
      return { ok: false, reason: next.blockReason, ledger: next };
    }
    return holdAttempt(ledger, index, "malformed-outcome-held");
  }

  const withinTokenBounds = record.calls.length === attempt.bounds.length && record.calls.every((call, callIndex) => {
    const bound = attempt.bounds[callIndex];
    return !!bound && safeNonNegativeInteger(call?.inputTokens) && safeNonNegativeInteger(call?.outputTokens) &&
      call.inputTokens <= bound.inputTokens && call.outputTokens <= bound.outputTokens;
  });
  const otherBooked = bookedUnits(ledger) - attempt.bookedUnits;
  const exceedsReservedCost = price.costUnits > attempt.reservedUnits;
  const exceedsCap = price.costUnits > ledger.capUnits - otherBooked;
  if (!withinTokenBounds || exceedsReservedCost || exceedsCap) {
    const next = cloneLedger(ledger);
    const failed = next.attempts[index];
    failed.status = "held";
    failed.actualUnits = price.costUnits;
    failed.bookedUnits = Math.max(failed.reservedUnits, price.costUnits);
    failed.uncertainty = [...new Set([...failed.uncertainty, "actual-exceeded-reserve"]), ...price.uncertainty];
    next.blocked = true;
    next.blockReason = exceedsCap ? "actual-over-cap" : "actual-exceeded-reserve";
    return { ok: false, reason: next.blockReason, ledger: next, price };
  }

  const next = cloneLedger(ledger);
  const settled = next.attempts[index];
  settled.status = "settled";
  settled.actualUnits = price.costUnits;
  settled.bookedUnits = price.costUnits;
  settled.uncertainty = [...new Set([...settled.uncertainty, ...price.uncertainty])];
  return { ok: true, ledger: next, price };
}
