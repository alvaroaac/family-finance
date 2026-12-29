"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  useTransition,
  type ReactElement,
} from "react";

import { Button } from "../../../components/ui";
import { formatBrlCents } from "../../../lib/format";
import type { ConflictDecision } from "../../../lib/pluggy/sync";
import type { ConflictItem, Result } from "./pluggy-actions";

type Candidate = ConflictItem["candidates"][number];
type Decision = ConflictDecision["action"];

const ACTIONS: { action: Decision; label: string }[] = [
  { action: "delete", label: "Excluir do sync" },
  { action: "keep", label: "Manter os dois" },
  { action: "link", label: "Vincular" },
];

/** One transaction can be offered both as it is and as a purchase to convert. */
function candidateKey({ type, id }: Candidate): string {
  return `${type}:${id}`;
}

/** "05/07/2030 · R$ 12,34". */
function entryDetail(entry: {
  occurredOn: string;
  amountCents: number;
}): string {
  const [year, month, day] = entry.occurredOn.split("-");
  return `${day}/${month}/${year} · ${formatBrlCents(entry.amountCents)}`;
}

/**
 * Entries the sync could not match by itself, each beside the purchases it may
 * be. Nothing is saved until one of the three actions is pressed.
 */
export function PluggyConflictsDialog({
  open,
  conflicts,
  onClose,
  onResolve,
}: {
  open: boolean;
  conflicts: ConflictItem[];
  onClose: () => void;
  onResolve: (decisions: ConflictDecision[]) => Promise<Result<unknown>>;
}): ReactElement {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState<Decision>("link");
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    const dialog = ref.current;
    if (dialog === null) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  function chosenCandidate({ key, candidates }: ConflictItem) {
    return candidates.length === 1
      ? candidates[0]
      : candidates.find((c) => candidateKey(c) === choices[key]);
  }

  const selected = conflicts.filter((c) => selectedKeys.includes(c.key));
  const targets = selected.map((c) => chosenCandidate(c)?.id);
  const chosen = targets.filter((target) => target !== undefined);
  const repeated = new Set(chosen).size < chosen.length;
  const canLink = chosen.length === selected.length && !repeated;

  function toggle(key: string) {
    setSelectedKeys((keys) =>
      keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key],
    );
  }

  function resolve(action: Decision) {
    const decisions = selected.map((conflict): ConflictDecision => {
      const candidate = chosenCandidate(conflict);
      return action === "link" && candidate
        ? {
            key: conflict.key,
            action,
            candidate: { type: candidate.type, id: candidate.id },
          }
        : { key: conflict.key, action };
    });
    setRunning(action);
    setError(null);
    startTransition(async () => {
      const result = await onResolve(decisions);
      if (result.ok) setSelectedKeys([]);
      else setError(result.message);
    });
  }

  return (
    <dialog
      ref={ref}
      className="ff-dialog ff-dialog--conflicts"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-description`}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="ff-dialog__surface">
        <div className="ff-dialog__header">
          <h2 id={`${id}-title`} className="ff-dialog__title ff-serif">
            Conflitos da sincronização
          </h2>
          <button
            type="button"
            className="ff-dialog__close"
            aria-label="Fechar"
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <p id={`${id}-description`} className="ff-dialog__description">
          Estes lançamentos do banco podem já estar no app. Selecione as linhas
          e escolha o que fazer.
        </p>

        <label className="ff-conflicts__all">
          <input
            type="checkbox"
            className="ff-check"
            checked={
              selected.length > 0 && selected.length === conflicts.length
            }
            disabled={pending}
            onChange={(event) =>
              setSelectedKeys(
                event.target.checked ? conflicts.map((c) => c.key) : [],
              )
            }
          />
          Selecionar todos
        </label>

        <ul className="ff-conflicts">
          {conflicts.map((conflict) => (
            <li key={conflict.key} className="ff-conflict">
              <label className="ff-conflict__entry">
                <input
                  type="checkbox"
                  className="ff-check"
                  checked={selectedKeys.includes(conflict.key)}
                  disabled={pending}
                  onChange={() => toggle(conflict.key)}
                />
                <span className="ff-conflict__text">
                  <strong>{conflict.description}</strong>
                  <span className="ff-conflict__detail">
                    {entryDetail(conflict)}
                    {conflict.installmentCount !== null
                      ? ` · ${conflict.installmentCount}x`
                      : ""}
                  </span>
                </span>
              </label>
              <fieldset className="ff-conflict__candidates" disabled={pending}>
                <legend className="ff-note">No app</legend>
                {conflict.candidates.length === 0 ? (
                  <span className="ff-note">Nenhuma compra parecida.</span>
                ) : null}
                {conflict.candidates.map((candidate) => (
                  <label
                    key={candidateKey(candidate)}
                    className="ff-conflict__entry"
                  >
                    <input
                      type="radio"
                      name={`${id}-${conflict.key}`}
                      checked={chosenCandidate(conflict) === candidate}
                      onChange={() =>
                        setChoices((current) => ({
                          ...current,
                          [conflict.key]: candidateKey(candidate),
                        }))
                      }
                    />
                    <span className="ff-conflict__text">
                      {candidate.type === "convert" ? (
                        <strong>Transformar em compra parcelada</strong>
                      ) : null}
                      <span>{candidate.description}</span>
                      <span className="ff-conflict__detail">
                        {entryDetail(candidate)}
                      </span>
                    </span>
                  </label>
                ))}
              </fieldset>
            </li>
          ))}
        </ul>

        <div className="ff-conflicts__footer">
          {repeated ? (
            <p className="ff-note">
              Duas linhas apontam para a mesma compra do app.
            </p>
          ) : null}
          {error !== null ? (
            <div role="alert" className="ff-alert ff-alert--negative">
              {error}
            </div>
          ) : null}
          <div className="ff-dialog__actions">
            {ACTIONS.map(({ action, label }) => (
              <Button
                key={action}
                variant={action === "link" ? "primary" : "ghost"}
                disabled={
                  pending ||
                  selected.length === 0 ||
                  (action === "link" && !canLink)
                }
                loading={pending && running === action}
                loadingText="Salvando…"
                onClick={() => resolve(action)}
              >
                {label}
              </Button>
            ))}
          </div>
        </div>
      </div>
    </dialog>
  );
}
