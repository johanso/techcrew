import { describe, expect, it } from "vitest";

import type { CiResult } from "@/lib/ci-gate";
import { formatRate, outcomeOf, parsePeriod, reworkCause, summarizeByDifficulty, summarizeRuns, type MetricRun } from "@/lib/run-metrics";

const ci = (round: number, state: CiResult["state"]): CiResult => ({ round, state, sha: "abc", total: 1, failing: [], preexisting: [] });
const run = (overrides: Partial<MetricRun> = {}): MetricRun => ({
  status: "completed",
  reworkRounds: 0,
  costMicros: 100_000,
  ci: null,
  leadSentBack: [],
  ...overrides,
});

describe("parsePeriod", () => {
  it("accepts the offered periods and defaults to 30 days", () => {
    expect(parsePeriod("7")).toBe(7);
    expect(parsePeriod("90")).toBe(90);
    expect(parsePeriod("14")).toBe(30);
    expect(parsePeriod(undefined)).toBe(30);
    expect(parsePeriod(["7"])).toBe(30);
  });
});

describe("outcomeOf", () => {
  it("maps run statuses to outcomes", () => {
    expect(outcomeOf("completed")).toBe("merged");
    expect(outcomeOf("awaiting_merge")).toBe("ready");
    expect(outcomeOf("cancelled")).toBe("stopped");
    expect(outcomeOf("queued")).toBe("running");
  });
});

describe("reworkCause", () => {
  it("reads the cause each round recorded", () => {
    const r = run({ reworkRounds: 3, ci: [ci(0, "failed"), ci(1, "passed"), ci(2, "passed")], reworkCauses: ["ci", "tests", "review"] });
    expect([0, 1, 2].map((round) => reworkCause(r, round))).toEqual(["ci", "tests", "review"]);
  });

  it("derives older runs' causes: CI first, then the Lead (a review), then the tests", () => {
    const r = run({ reworkRounds: 3, ci: [ci(0, "failed"), ci(1, "passed"), ci(2, "passed")], leadSentBack: [1] });
    expect([0, 1, 2].map((round) => reworkCause(r, round))).toEqual(["ci", "review", "tests"]);
  });
});

describe("summarizeRuns", () => {
  it("is empty-safe", () => {
    const m = summarizeRuns([]);
    expect(m.runs).toBe(0);
    expect(m.successRate).toBeNull();
    expect(m.firstPassRate).toBeNull();
    expect(m.ciPassRate).toBeNull();
    expect(m.costPerDeliveredMicros).toBeNull();
    expect(formatRate(m.successRate)).toBe("—");
  });

  it("counts outcomes, rates, rework causes and the full price of a delivered card", () => {
    const m = summarizeRuns([
      run({ ci: [ci(0, "passed")] }),
      run({ status: "awaiting_merge", reworkRounds: 1, ci: [ci(0, "failed"), ci(1, "passed")], costMicros: 300_000 }),
      run({ status: "failed", reworkRounds: 2, leadSentBack: [0, 1], costMicros: 500_000, ci: [ci(0, "none")] }),
      run({ status: "cancelled", costMicros: 50_000 }),
      run({ status: "needs_info", costMicros: 50_000 }),
    ]);
    expect(m.outcomes).toEqual({ merged: 1, ready: 1, failed: 1, stopped: 1, needs_info: 1, running: 0 });
    expect(m.delivered).toBe(2);
    expect(m.successRate).toBeCloseTo(2 / 3);
    expect(m.firstPassRate).toBe(0.5);
    expect(m.reworkCauses).toEqual({ ci: 1, tests: 0, review: 2 });
    expect(m.ciDecided).toBe(3);
    expect(m.ciPassRate).toBeCloseTo(2 / 3);
    expect(m.totalCostMicros).toBe(1_000_000);
    expect(m.costPerDeliveredMicros).toBe(500_000);
    expect(formatRate(m.successRate)).toBe("67%");
    expect(m.planRuns).toBe(0);
  });

  it("counts runs on the owner's plans and keeps their usage out of the cost", () => {
    const m = summarizeRuns([run({ costMicros: 0, onPlan: true }), run({ costMicros: 200_000 }), run({ status: "failed", costMicros: 40_000, onPlan: true })]);
    expect(m.planRuns).toBe(2);
    expect(m.totalCostMicros).toBe(240_000);
    expect(m.costPerDeliveredMicros).toBe(120_000);
  });
});

describe("summarizeByDifficulty", () => {
  it("lists every difficulty with its runs, delivery and price per delivered card", () => {
    const rows = summarizeByDifficulty([
      run({ difficulty: "easy", costMicros: 100_000 }),
      run({ difficulty: "easy", status: "failed", costMicros: 60_000 }),
      run({ difficulty: "hard", status: "awaiting_merge", costMicros: 900_000 }),
      run({ difficulty: null, costMicros: 1 }),
    ]);
    expect(rows.map((row) => row.difficulty)).toEqual(["easy", "medium", "hard"]);
    expect(rows[0]).toEqual({ difficulty: "easy", runs: 2, delivered: 1, failed: 1, costMicros: 160_000, successRate: 0.5, costPerDeliveredMicros: 160_000 });
    expect(rows[1]).toMatchObject({ runs: 0, successRate: null, costPerDeliveredMicros: null });
    expect(rows[2]).toMatchObject({ runs: 1, delivered: 1, costPerDeliveredMicros: 900_000 });
    expect(summarizeRuns([run({ difficulty: "medium" })]).byDifficulty[1]!.runs).toBe(1);
  });
});
