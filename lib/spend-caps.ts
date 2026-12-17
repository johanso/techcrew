// Spending limits (docs/improvement-plan.md part 4): a cap per card run and an optional monthly cap per workspace.
// Pure and client-safe. Only API spend counts: a stage on the owner's plan spends no money and keeps its max turns.

const MICROS_PER_CENT = 10_000;

export const RUN_CAP_DEFAULT_CENTS = 300;
export const RUN_CAP_MIN_CENTS = 10;
export const MONTHLY_CAP_MAX_CENTS = 100_000;

export type CapProblem = { kind: "run" | "month"; message: string };

function dollars(cents: number) {
  return (cents / 100).toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** Which cap, if any, the spend has reached. The run's cap is checked first: it is the one the owner can act on. */
export function capProblem(input: {
  runSpentMicros: number;
  monthSpentMicros: number;
  runCapCents: number;
  monthlyCapCents: number | null;
}): CapProblem | null {
  if (input.runSpentMicros >= input.runCapCents * MICROS_PER_CENT) {
    return { kind: "run", message: `This card reached its ${dollars(input.runCapCents)} cap.` };
  }
  if (input.monthlyCapCents !== null && input.monthSpentMicros >= input.monthlyCapCents * MICROS_PER_CENT) {
    return { kind: "month", message: `This workspace reached its monthly cap of ${dollars(input.monthlyCapCents)}.` };
  }
  return null;
}

/** What Run and auto pickup say when the month's cap is already reached. */
export function monthCapRefusal(monthlyCapCents: number) {
  return `This workspace reached its monthly cap of ${dollars(monthlyCapCents)}. Raise it in Settings → Spending limits to run cards.`;
}

/** The form's dollars → whole cents. `null` for an empty monthly field (no cap); a string for an error. */
export function parseCapCents(
  raw: unknown,
  { optional, label }: { optional: boolean; label: string }
): { ok: true; cents: number | null } | { ok: false; error: string } {
  const text = typeof raw === "string" ? raw.trim().replace(/^\$/, "") : "";
  if (text === "") {
    return optional ? { ok: true, cents: null } : { ok: false, error: `Set ${label}.` };
  }
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return { ok: false, error: `Use dollars, like 3 or 3.50.` };
  const cents = Math.round(Number(text) * 100);
  if (cents < RUN_CAP_MIN_CENTS || cents > MONTHLY_CAP_MAX_CENTS) {
    return { ok: false, error: `Set an amount between ${dollars(RUN_CAP_MIN_CENTS)} and ${dollars(MONTHLY_CAP_MAX_CENTS).replace(".00", "")}.` };
  }
  return { ok: true, cents };
}
