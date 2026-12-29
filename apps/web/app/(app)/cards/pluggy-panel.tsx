"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type ReactElement } from "react";

import { Button, Card, Field, Input, Select } from "../../../components/ui";
import { faturaMonthLabel } from "../../../lib/fatura";
import { formatBrlCents } from "../../../lib/format";
import { CardBillActionError, useCardBillAction } from "./card-bill-action";
import {
  connectPluggyAction,
  previewPluggySyncAction,
  resolvePluggyConflictsAction,
  runPluggySyncAction,
  type Result,
  type SyncPreview,
  type SyncSummary,
} from "./pluggy-actions";
import { OfxCheckForm } from "./ofx-check-form";
import { PluggyConflictsDialog } from "./pluggy-conflicts-dialog";
import type { PluggyConnectionView, PluggyView } from "./pluggy-view";

const RECONNECT_MESSAGE =
  "Reconecte o banco na Pluggy para continuar sincronizando.";

const COUNT_LABELS: Record<keyof SyncSummary, [one: string, many: string]> = {
  created: ["criado", "criados"],
  linked: ["vinculado", "vinculados"],
  updated: ["atualizado", "atualizados"],
  removed: ["removido", "removidos"],
  conflicts: ["conflito", "conflitos"],
  skippedPayments: ["pagamento ignorado", "pagamentos ignorados"],
  refunds: ["estorno", "estornos"],
  withoutBill: ["sem fatura", "sem fatura"],
  invalid: ["inválido", "inválidos"],
};

const PREVIEW_COUNTS = Object.keys(COUNT_LABELS) as (keyof SyncSummary)[];
/** Conflicts have their own button; payments and refunds repeat on every sync. */
const RESULT_COUNTS = PREVIEW_COUNTS.filter(
  (key) => !["conflicts", "skippedPayments", "refunds"].includes(key),
);

/** "3 criados · 1 atualizado", without the zero counts. */
function countsLabel(
  summary: SyncSummary,
  keys: (keyof SyncSummary)[],
): string {
  return keys
    .filter((key) => summary[key] > 0)
    .map(
      (key) =>
        `${summary[key]} ${COUNT_LABELS[key][summary[key] === 1 ? 0 : 1]}`,
    )
    .join(" · ");
}

function resultLabel(summary: SyncSummary): string {
  const counts = countsLabel(summary, RESULT_COUNTS);
  return counts === "" && summary.conflicts === 0 ? "Tudo em dia." : counts;
}

/** A request that never got an answer is a failure like any other. */
async function settle<T>(request: Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await request;
  } catch {
    return {
      ok: false,
      message: "Não foi possível falar com o servidor. Tente de novo.",
    };
  }
}

/** "Sincronização" on /cards: one card per connection, plus the connect form. */
export function PluggyPanel({ view }: { view: PluggyView }): ReactElement {
  return (
    <section className="ff-pluggy" aria-labelledby="sincronizacao">
      <h2 id="sincronizacao" className="ff-h2">
        Sincronização
      </h2>
      {view.connections.map((connection) => (
        <ConnectionCard key={connection.id} connection={connection} />
      ))}
      {view.freeCards.length > 0 ? (
        <ConnectForm cards={view.freeCards} />
      ) : null}
    </section>
  );
}

function ConnectForm({
  cards,
}: {
  cards: PluggyView["freeCards"];
}): ReactElement {
  const { state, pending, onSubmit } = useCardBillAction(connectPluggyAction);

  return (
    <Card>
      {/* Sent before the page is interactive, a GET would put the ID in the URL. */}
      <form method="post" onSubmit={onSubmit}>
        <div className="ff-form-grid">
          <Field label="ID da conexão Pluggy">
            <Input
              type="text"
              name="itemId"
              aria-label="ID da conexão Pluggy"
              autoComplete="off"
              required
            />
          </Field>
          <Field label="Cartão">
            <Select
              name="creditCardId"
              aria-label="Cartão"
              defaultValue={cards.length === 1 ? cards[0]?.id : ""}
              required
            >
              {cards.length === 1 ? null : <option value="">—</option>}
              {cards.map((card) => (
                <option key={card.id} value={card.id}>
                  {card.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        <CardBillActionError state={state} />
        <div className="ff-fatura__buttons">
          <Button
            type="submit"
            variant="primary"
            loading={pending}
            loadingText="Conectando…"
          >
            Conectar
          </Button>
        </div>
      </form>
    </Card>
  );
}

function ConnectionCard({
  connection,
}: {
  connection: PluggyConnectionView;
}): ReactElement {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [running, setRunning] = useState<"preview" | "sync">("sync");
  // A preview is only good for the page data it was made with.
  const [preview, setPreview] = useState<{
    value: SyncPreview;
    connection: PluggyConnectionView;
  } | null>(null);
  const [summary, setSummary] = useState<SyncSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflictsOpen, setConflictsOpen] = useState(false);

  const currentPreview =
    preview?.connection === connection ? preview.value : null;
  const waiting = connection.conflicts.length;
  const alerts = new Set<string>();
  if (connection.reconnect) alerts.add(RECONNECT_MESSAGE);
  if (error !== null) alerts.add(error);

  function requestPreview() {
    setRunning("preview");
    setError(null);
    startTransition(async () => {
      const result = await settle(previewPluggySyncAction(connection.id));
      setPreview(result.ok ? { value: result.value, connection } : null);
      if (!result.ok) setError(result.message);
    });
  }

  function sync() {
    setRunning("sync");
    setError(null);
    setSummary(null);
    startTransition(async () => {
      const result = await settle(runPluggySyncAction(connection.id));
      setPreview(null);
      if (result.ok) {
        setSummary(result.value);
        setConflictsOpen(result.value.conflicts > 0);
      } else {
        setError(result.message);
        // Actions refresh the page only on success.
        router.refresh();
      }
    });
  }

  return (
    <Card>
      <div className="ff-name ff-name--lg">{connection.cardName}</div>
      <div className="ff-name-sub">{connection.bankName}</div>
      {connection.lastSyncedAt !== null ? (
        <div className="ff-name-sub">
          Última sincronização: {connection.lastSyncedAt}
        </div>
      ) : null}
      {connection.active && connection.bankUpdatedAt !== null ? (
        <div className="ff-name-sub">
          Dados do banco de: {connection.bankUpdatedAt}
        </div>
      ) : null}

      {[...alerts].map((message) => (
        <div key={message} role="alert" className="ff-alert ff-alert--negative">
          {message}
        </div>
      ))}

      <div role="status" className="ff-pluggy__result">
        {summary !== null ? resultLabel(summary) : null}
        {currentPreview !== null ? <Preview preview={currentPreview} /> : null}
      </div>

      <div className="ff-fatura__buttons">
        {connection.active ? null : (
          <Button
            variant={currentPreview === null ? "primary" : "ghost"}
            disabled={pending}
            loading={pending && running === "preview"}
            loadingText="Gerando prévia…"
            onClick={requestPreview}
          >
            Ver prévia
          </Button>
        )}
        {connection.active || currentPreview !== null ? (
          <Button
            variant="primary"
            disabled={pending}
            loading={pending && running === "sync"}
            loadingText="Sincronizando…"
            onClick={sync}
          >
            {connection.active ? "Sincronizar" : "Ativar sincronização"}
          </Button>
        ) : null}
        {waiting > 0 ? (
          <Button variant="link" onClick={() => setConflictsOpen(true)}>
            {waiting === 1
              ? "1 conflito para resolver"
              : `${waiting} conflitos para resolver`}
          </Button>
        ) : null}
      </div>

      {connection.active ? <OfxCheckForm connectionId={connection.id} /> : null}

      <PluggyConflictsDialog
        open={conflictsOpen && waiting > 0}
        conflicts={connection.conflicts}
        onClose={() => setConflictsOpen(false)}
        onResolve={async (decisions) => {
          const result = await settle(
            resolvePluggyConflictsAction(connection.id, decisions),
          );
          if (!result.ok) router.refresh();
          return result;
        }}
      />
    </Card>
  );
}

function Preview({ preview }: { preview: SyncPreview }): ReactElement {
  return (
    <>
      <p>{countsLabel(preview, PREVIEW_COUNTS) || "Tudo em dia."}</p>
      {preview.bills.length > 0 ? (
        <table className="ff-pluggy__bills">
          <thead>
            <tr>
              <th scope="col">Fatura</th>
              <th scope="col">Banco</th>
              <th scope="col">No app</th>
            </tr>
          </thead>
          <tbody>
            {preview.bills.map((bill) => (
              <tr key={bill.month}>
                <th scope="row">{faturaMonthLabel(bill.month)}</th>
                <td className="ff-num">{formatBrlCents(bill.bankCents)}</td>
                <td className="ff-num">{formatBrlCents(bill.appCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </>
  );
}
