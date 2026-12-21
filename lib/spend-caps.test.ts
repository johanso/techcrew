import { describe, expect, it } from "vitest";

import { capProblem, parseCapCents } from "@/lib/spend-caps";

const base = { runSpentMicros: 0, monthSpentMicros: 0, runCapCents: 300, monthlyCapCents: null };

describe("capProblem", () => {
  it("passes under both caps and with no monthly cap", () => {
    expect(capProblem({ ...base, runSpentMicros: 2_990_000, monthSpentMicros: 9_000_000_000 })).toBeNull();
  });
  it("stops a run at its cap, exactly", () => {
    expect(capProblem({ ...base, runSpentMicros: 3_000_000 })).toEqual({ kind: "run", message: "This card reached its $3.00 cap." });
  });
  it("stops at the monthly cap", () => {
    expect(capProblem({ ...base, monthSpentMicros: 50_000_000, monthlyCapCents: 5000 })).toEqual({
      kind: "month",
      message: "This workspace reached its monthly cap of $50.00.",
    });
    expect(capProblem({ ...base, monthSpentMicros: 49_990_000, monthlyCapCents: 5000 })).toBeNull();
  });
  it("names the run cap first when both are reached", () => {
    expect(capProblem({ ...base, runSpentMicros: 4_000_000, monthSpentMicros: 99_000_000, monthlyCapCents: 5000 })?.kind).toBe("run");
  });
});

describe("parseCapCents", () => {
  const run = { optional: false, label: "a limit per card run" };
  const month = { optional: true, label: "a monthly limit" };
  it("reads dollars", () => {
    expect(parseCapCents("3", run)).toEqual({ ok: true, cents: 300 });
    expect(parseCapCents(" $3.50 ", run)).toEqual({ ok: true, cents: 350 });
    expect(parseCapCents("0.10", run)).toEqual({ ok: true, cents: 10 });
    expect(parseCapCents("1000", month)).toEqual({ ok: true, cents: 100_000 });
  });
  it("treats an empty monthly field as no cap, but not the run's", () => {
    expect(parseCapCents("", month)).toEqual({ ok: true, cents: null });
    expect(parseCapCents(null, month)).toEqual({ ok: true, cents: null });
    expect(parseCapCents("", run).ok).toBe(false);
  });
  it("refuses bad or out-of-range input", () => {
    for (const bad of ["abc", "-1", "1e3", "3.555", "0.05", "1000.01", "0"]) expect(parseCapCents(bad, run).ok).toBe(false);
  });
});
