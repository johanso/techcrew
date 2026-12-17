"use client";

import { startTransition, useActionState, useState } from "react";
import { CheckIcon, PlusIcon, ScanSearchIcon, Trash2Icon } from "lucide-react";

import { detectChecksAction, saveChecksAction, type ChecksFormState } from "@/app/dashboard/[workspaceId]/settings/actions";
import { FormMessage } from "@/components/auth/form-parts";
import { Button } from "@/components/ui/button";
import { Field, FieldError } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useFieldErrors } from "@/hooks/use-field-errors";
import { VERIFY_COMMAND_MAX, VERIFY_LABEL_MAX, VERIFY_MAX_COMMANDS, type VerifyCommand } from "@/lib/verify-config";

type Row = VerifyCommand & { key: number };

let nextKey = 0;
const withKeys = (commands: VerifyCommand[]): Row[] => commands.map((command) => ({ ...command, key: nextKey++ }));
const same = (rows: Row[], saved: VerifyCommand[]) => rows.length === saved.length && rows.every((row, i) => row.label === saved[i]!.label && row.command === saved[i]!.command);

/** Settings → Checks: an ordered list of label + command rows, saved with the workspace. */
export function ChecksForm({ workspaceId, saved }: { workspaceId: number; saved: VerifyCommand[] }) {
  const [state, formAction, pending] = useActionState<ChecksFormState, FormData>(saveChecksAction.bind(null, workspaceId), {});
  const { errorFor, onChange } = useFieldErrors(state);
  const [rows, setRows] = useState<Row[]>(() => withKeys(saved));
  const [detecting, setDetecting] = useState(false);
  const [detectMessage, setDetectMessage] = useState<string | null>(null);
  const dirty = !same(rows, saved);

  const update = (key: number, patch: Partial<VerifyCommand>) => setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));

  async function detect() {
    setDetecting(true);
    setDetectMessage(null);
    const result = await detectChecksAction(workspaceId);
    setDetecting(false);
    if (result.ok) setRows(withKeys(result.commands));
    else setDetectMessage(result.error);
  }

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
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No checks yet. Detect them from the repository or add your own, like a typecheck, the tests or the build.</p>
      ) : (
        <ol className="flex flex-col gap-3">
          {rows.map((row, index) => (
            <li key={row.key} className="grid gap-2 sm:grid-cols-[12rem_1fr_auto] sm:items-start">
              <Field>
                <Input
                  name="label"
                  aria-label={`Name of check ${index + 1}`}
                  placeholder="Name"
                  maxLength={VERIFY_LABEL_MAX}
                  value={row.label}
                  onChange={(event) => update(row.key, { label: event.target.value })}
                  className="h-10"
                />
                <FieldError>{errorFor(`label-${index}`)}</FieldError>
              </Field>
              <Field>
                <Input
                  name="command"
                  aria-label={`Command of check ${index + 1}`}
                  placeholder="npm test"
                  maxLength={VERIFY_COMMAND_MAX}
                  value={row.command}
                  onChange={(event) => update(row.key, { command: event.target.value })}
                  className="h-10 font-mono"
                />
                <FieldError>{errorFor(`command-${index}`)}</FieldError>
              </Field>
              <Button type="button" variant="ghost" size="icon" className="size-10" aria-label={`Remove check ${index + 1}`} onClick={() => setRows((current) => current.filter((r) => r.key !== row.key))}>
                <Trash2Icon />
              </Button>
            </li>
          ))}
        </ol>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" className="h-9" disabled={rows.length >= VERIFY_MAX_COMMANDS} onClick={() => setRows((current) => [...current, { key: nextKey++, label: "", command: "" }])}>
          <PlusIcon data-icon="inline-start" />
          Add check
        </Button>
        <Button type="button" variant="outline" className="h-9" disabled={detecting} onClick={detect}>
          {detecting ? <Spinner /> : <ScanSearchIcon data-icon="inline-start" />}
          {detecting ? "Detecting…" : "Detect from repository"}
        </Button>
      </div>
      {detectMessage && (
        <p role="status" className="text-xs text-muted-foreground">
          {detectMessage}
        </p>
      )}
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
          {pending ? "Saving…" : "Save checks"}
        </Button>
      </div>
    </form>
  );
}
