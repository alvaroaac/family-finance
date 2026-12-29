"use client";

import {
  useRef,
  useState,
  useTransition,
  type FormEvent,
  type ReactElement,
} from "react";
import { addMonthsYm, currentHouseholdMonth } from "@family-finance/domain";

import { Button, Field, Input } from "../../../components/ui";
import { formatBrlCents } from "../../../lib/format";
import {
  MAX_OFX_BYTES,
  OFX_CHECK_ERROR,
  OFX_READ_ERROR,
} from "../../../lib/pluggy/ofx-check";
import {
  checkClosedBillAction,
  type OfxCheckResult,
  type Result,
} from "./pluggy-actions";

export function OfxCheckForm({
  connectionId,
}: {
  connectionId: string;
}): ReactElement {
  const month = useRef<HTMLInputElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<Result<OfxCheckResult> | null>(null);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const billMonth = month.current!.value;
    const file = upload.current?.files?.[0];
    if (!file || !file.size || file.size > MAX_OFX_BYTES) {
      setResult({ ok: false, message: OFX_READ_ERROR });
      return;
    }
    setResult(null);
    startTransition(async () => {
      try {
        setResult(await checkClosedBillAction(connectionId, billMonth, file));
      } catch {
        setResult({ ok: false, message: OFX_CHECK_ERROR });
      }
    });
  }

  return (
    <details className="ff-pluggy__ofx">
      <summary>Conferir fatura com OFX</summary>
      <form onSubmit={submit}>
        <div className="ff-form-grid">
          <Field label="Fatura">
            <Input
              type="month"
              name="billMonth"
              aria-label="Fatura"
              ref={month}
              defaultValue={addMonthsYm(currentHouseholdMonth(), -1)}
              disabled={pending}
              required
            />
          </Field>
          <Field label="Arquivo OFX">
            <Input
              type="file"
              name="file"
              aria-label="Arquivo OFX"
              ref={upload}
              accept=".ofx"
              disabled={pending}
              required
            />
          </Field>
        </div>
        {result?.ok === false ? (
          <div role="alert" className="ff-alert ff-alert--negative">
            {result.message}
          </div>
        ) : null}
        <div className="ff-fatura__buttons">
          <Button
            type="submit"
            variant="primary"
            loading={pending}
            loadingText="Conferindo…"
          >
            Conferir
          </Button>
        </div>
      </form>
      <div role="status" className="ff-pluggy__result">
        {result?.ok ? <Report value={result.value} /> : null}
      </div>
    </details>
  );
}

function matchedLabel(count: number) {
  if (count === 0) return "Nenhum lançamento conferido.";
  if (count === 1) return "1 lançamento conferido.";
  return `${count} lançamentos conferidos.`;
}

function Report({ value }: { value: OfxCheckResult }): ReactElement {
  const { matched, onlyInBank, onlyInApp, differentAmount } = value;
  const differences =
    onlyInBank.length + onlyInApp.length + differentAmount.length;
  return (
    <>
      <p>{matchedLabel(matched)}</p>
      {matched > 0 && !differences ? (
        <p>A fatura confere com o banco.</p>
      ) : null}
      <Entries title="Só no banco" rows={onlyInBank} />
      <Entries title="Só no app" rows={onlyInApp} />
      <Entries title="Valor diferente" rows={differentAmount} />
    </>
  );
}

function Entries({
  title,
  rows,
}: {
  title: string;
  rows: OfxCheckResult["onlyInApp"] | OfxCheckResult["differentAmount"];
}) {
  if (!rows.length) return null;
  return (
    <>
      <h3 className="ff-name">{title}</h3>
      <ul className="ff-pluggy__entries">
        {rows.map((row, index) => (
          <li key={index}>
            <span>
              {row.occurredOn.split("-").reverse().join("/")} ·{" "}
              {row.description}
            </span>
            {"amountCents" in row ? (
              <span>{formatBrlCents(row.amountCents)}</span>
            ) : (
              <>
                <span>Banco: {formatBrlCents(row.bankAmountCents)}</span>
                <span>No app: {formatBrlCents(row.appAmountCents)}</span>
              </>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}
