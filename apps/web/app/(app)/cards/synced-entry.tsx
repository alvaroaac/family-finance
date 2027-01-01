"use client";

import { useState, type ReactElement } from "react";

import type { SyncInfo } from "@family-finance/db";

import { Badge, Button } from "../../../components/ui";
import { formatBrlCents } from "../../../lib/format";
import { CardBillActionError, useCardBillAction } from "./card-bill-action";
import {
  confirmSyncedEntryAction,
  deleteSyncedPlanAction,
} from "./pluggy-actions";

export const DELETE_PLAN_CONFIRMATION =
  "Excluir esta compra e todas as parcelas? Ela não volta na próxima sincronização.";

/** What the bank says about an entry; nothing when it never came from sync. */
export function SyncLabels({
  sync,
}: {
  sync: SyncInfo | null;
}): ReactElement | null {
  if (sync === null) return null;
  const [, month, day] = sync.bankOccurredOn?.split("-") ?? [];
  return (
    <div className="ff-sync">
      <span>
        {sync.verified ? "Sincronizado" : "Sincronizado · não verificado"}
      </span>
      {sync.verified ? null : <ConfirmEntry recordIds={sync.recordIds} />}
      {sync.bankAmountCents !== null ? (
        <span>Valor no banco: {formatBrlCents(sync.bankAmountCents)}</span>
      ) : null}
      {sync.bankOccurredOn !== null ? (
        <span>
          Data no banco: {day}/{month}
        </span>
      ) : null}
      {sync.missing ? (
        <Badge tone="warn">Não aparece mais no banco</Badge>
      ) : null}
    </div>
  );
}

function ConfirmEntry({ recordIds }: { recordIds: string[] }): ReactElement {
  const { state, pending, onSubmit } = useCardBillAction(() =>
    confirmSyncedEntryAction(recordIds),
  );
  return (
    <form onSubmit={onSubmit}>
      <Button
        type="submit"
        variant="link"
        loading={pending}
        loadingText="Confirmando…"
      >
        Confirmar
      </Button>
      <CardBillActionError state={state} />
    </form>
  );
}

/** "Excluir" for a purchase in installments that sync created. */
export function DeleteSyncedPlan({
  groupId,
  description,
}: {
  groupId: string;
  description: string;
}): ReactElement {
  const [confirming, setConfirming] = useState(false);
  const { state, pending, onSubmit } = useCardBillAction(() =>
    deleteSyncedPlanAction(groupId),
  );

  if (!confirming) {
    return (
      <Button
        variant="link"
        ariaLabel={`Excluir ${description}`}
        onClick={() => setConfirming(true)}
      >
        Excluir
      </Button>
    );
  }
  return (
    <form onSubmit={onSubmit} className="ff-sync__delete">
      <span className="ff-row-confirm__text">{DELETE_PLAN_CONFIRMATION}</span>
      <Button
        type="submit"
        className="ff-btn--danger-solid"
        loading={pending}
        loadingText="Excluindo…"
      >
        Excluir
      </Button>
      <Button
        className="ff-btn--ghost-sm"
        disabled={pending}
        onClick={() => setConfirming(false)}
      >
        Deixa pra lá
      </Button>
      <CardBillActionError state={state} />
    </form>
  );
}
