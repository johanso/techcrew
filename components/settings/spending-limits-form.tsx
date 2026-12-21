"use client";

import { startTransition, useActionState, useState } from "react";
import { CheckIcon } from "lucide-react";

import { saveLimitsAction, type LimitsFormState } from "@/app/dashboard/[workspaceId]/settings/actions";
import { FormMessage } from "@/components/auth/form-parts";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import { useFieldErrors } from "@/hooks/use-field-errors";

const toDollars = (cents: number | null) => (cents === null ? "" : String(cents / 100));

/** Settings → This workspace → Spending limits: the cap per card run and the optional monthly cap, in dollars. */
export function SpendingLimitsForm({
  workspaceId,
  runCapCents,
  monthlyCapCents,
}: {
  workspaceId: number;
  runCapCents: number;
  monthlyCapCents: number | null;
}) {
  const [state, formAction, pending] = useActionState<LimitsFormState, FormData>(saveLimitsAction.bind(null, workspaceId), {});
  const { errorFor, onChange } = useFieldErrors(state);
  const [runCap, setRunCap] = useState(toDollars(runCapCents));
  const [monthlyCap, setMonthlyCap] = useState(toDollars(monthlyCapCents));
  const dirty = runCap.trim() !== toDollars(runCapCents) || monthlyCap.trim() !== toDollars(monthlyCapCents);

  return (
    <form
      onChange={onChange}
      // Dispatched by hand: a form `action` resets the form afterwards.
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        startTransition(() => formAction(data));
      }}
      className="flex flex-col gap-4 border-t border-border/70 p-6"
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field data-invalid={!!errorFor("runCap")}>
          <FieldLabel htmlFor="limit-run">Per card run</FieldLabel>
          <InputGroup className="h-10">
            <InputGroupAddon>$</InputGroupAddon>
            <InputGroupInput
              id="limit-run"
              name="runCap"
              inputMode="decimal"
              value={runCap}
              onChange={(event) => setRunCap(event.target.value)}
              aria-invalid={!!errorFor("runCap")}
              className="tabular-nums"
            />
          </InputGroup>
          <FieldError>{errorFor("runCap")}</FieldError>
        </Field>
        <Field data-invalid={!!errorFor("monthlyCap")}>
          <FieldLabel htmlFor="limit-month">Per month (optional)</FieldLabel>
          <InputGroup className="h-10">
            <InputGroupAddon>$</InputGroupAddon>
            <InputGroupInput
              id="limit-month"
              name="monthlyCap"
              inputMode="decimal"
              placeholder="No limit"
              value={monthlyCap}
              onChange={(event) => setMonthlyCap(event.target.value)}
              aria-invalid={!!errorFor("monthlyCap")}
              className="tabular-nums"
            />
          </InputGroup>
          <FieldError>{errorFor("monthlyCap")}</FieldError>
        </Field>
      </div>
      <FieldDescription>A run stops when it reaches a limit. Runs on your Claude plan are limited by turns, not money.</FieldDescription>
      <FormMessage message={state.message} />
      <div className="flex items-center justify-end gap-3">
        {state.ok && !dirty && !pending && (
          <span role="status" className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <CheckIcon className="size-3.5 text-success" />
            Saved
          </span>
        )}
        <Button type="submit" className="h-10" disabled={pending || !dirty}>
          {pending && <Spinner />}
          {pending ? "Saving…" : "Save limits"}
        </Button>
      </div>
    </form>
  );
}
