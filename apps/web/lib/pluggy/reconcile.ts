import { normalizeDescription } from "@family-finance/importers";

import type { BankEntry } from "./transform";

export type StoredRecord = {
  id: string;
  pluggyTransactionId: string;
  state: "linked" | "conflict" | "dismissed";
  transactionId: string | null;
  installmentId: string | null;
  kind: "expense" | "income";
  status: "PENDING" | "POSTED";
  pluggyBillId: string | null;
  amountCents: number;
  occurredOn: string;
  billMonth: string;
  descriptionKey: string;
  planKey: string | null;
  installmentNumber: number | null;
  verified: boolean;
  missing: boolean;
};

export type AppEntry = {
  id: string;
  kind: "expense" | "income";
  amountCents: number;
  occurredOn: string;
  description: string;
  linked: boolean;
};

export type AppPlan = {
  groupId: string;
  description: string;
  purchasedOn: string;
  installmentCount: number;
  totalAmountCents: number;
  linked: boolean;
  parcels: {
    id: string;
    number: number;
    amountCents: number;
    dueMonth: string;
    linked: boolean;
  }[];
};

export type Category = {
  categoryId: string | null;
  subcategoryId: string | null;
};

export type Operation =
  | { type: "create_transaction"; entry: BankEntry; category: Category }
  | {
      type: "create_plan";
      entries: BankEntry[];
      totalAmountCents: number;
      category: Category;
    }
  | { type: "add_parcel"; groupId: string; entry: BankEntry }
  | { type: "link_transaction"; entry: BankEntry; transactionId: string }
  | { type: "link_parcel"; entry: BankEntry; installmentId: string }
  | {
      type: "convert_transaction";
      entries: BankEntry[];
      totalAmountCents: number;
      transactionId: string;
    }
  | { type: "hold"; entries: BankEntry[] }
  | { type: "dismiss"; pluggyTransactionIds: string[] }
  | { type: "replace_id"; recordId: string; entry: BankEntry }
  | { type: "update"; recordId: string; entry: BankEntry }
  | { type: "missing"; recordId: string };

export type Candidate =
  | { type: "transaction"; id: string }
  | { type: "plan"; id: string }
  | { type: "convert"; id: string };

type Match = { candidate: Candidate; clear: boolean };

function closeDates(a: string, b: string, days = 5): boolean {
  // Both inputs are already calendar dates. ISO date-only strings parse at
  // UTC midnight, so a local daylight saving transition never adds an hour.
  return Math.abs(Date.parse(a) - Date.parse(b)) <= days * 86_400_000;
}

export function planTotal(entries: BankEntry[]): number {
  const sum = entries.reduce((total, entry) => total + entry.amountCents, 0);
  const first = Math.min(...entries.map((entry) => entry.installment!.number));
  return sum + (first - 1) * Math.round(sum / entries.length);
}

function matchPlan(entries: BankEntry[], plan: AppPlan): Match | null {
  const first = entries[0]!;
  const { count, purchasedOn } = first.installment!;
  if (plan.linked || plan.installmentCount !== count) return null;

  let exact = true;
  for (const entry of entries) {
    const parcel = plan.parcels.find(
      (p) => p.number === entry.installment!.number,
    );
    if (!parcel || parcel.linked) return null;
    const difference = Math.abs(entry.amountCents - parcel.amountCents);
    if (difference > 10) return null;
    if (difference !== 0) exact = false;
  }
  return {
    candidate: { type: "plan", id: plan.groupId },
    clear:
      exact &&
      (closeDates(purchasedOn, plan.purchasedOn) ||
        // A yearly renewal has the same description, so also bound the date.
        (closeDates(purchasedOn, plan.purchasedOn, 31) &&
          normalizeDescription(first.description) ===
            normalizeDescription(plan.description))),
  };
}

function matches(
  entries: BankEntry[],
  appEntries: AppEntry[],
  appPlans: AppPlan[],
): Match[] {
  const first = entries[0];
  if (!first) return [];
  const result: Match[] = [];
  if (first.installment) {
    for (const plan of appPlans) {
      const match = matchPlan(entries, plan);
      if (match) result.push(match);
    }
    const total = planTotal(entries);
    for (const app of appEntries) {
      if (
        !app.linked &&
        app.kind === "expense" &&
        app.amountCents === total &&
        closeDates(first.installment.purchasedOn, app.occurredOn)
      )
        result.push({
          candidate: { type: "convert", id: app.id },
          clear: false,
        });
    }
  } else {
    for (const app of appEntries) {
      if (app.linked || app.kind !== first.kind) continue;
      const difference = Math.abs(first.amountCents - app.amountCents);
      if (difference <= 10 && closeDates(first.occurredOn, app.occurredOn))
        result.push({
          candidate: { type: "transaction", id: app.id },
          clear: difference === 0,
        });
    }
  }
  return result;
}

export function findCandidates(
  held: BankEntry[],
  appEntries: AppEntry[],
  appPlans: AppPlan[],
): Candidate[] {
  return matches(held, appEntries, appPlans)
    .map((match) => match.candidate)
    .sort((a, b) => b.type.localeCompare(a.type) || a.id.localeCompare(b.id));
}

function withPlanKey(entry: BankEntry, planKey: string | null): BankEntry {
  if (!entry.installment || entry.installment.planKey === planKey) return entry;
  if (planKey === null) return { ...entry, installment: null };
  return { ...entry, installment: { ...entry.installment, planKey } };
}

function inactive(record: StoredRecord): boolean {
  return (
    record.state === "dismissed" ||
    (record.state === "linked" &&
      !record.transactionId &&
      !record.installmentId)
  );
}

function needsUpdate(record: StoredRecord, entry: BankEntry): boolean {
  return (
    !inactive(record) &&
    (record.missing ||
      record.amountCents !== entry.amountCents ||
      record.occurredOn !== entry.occurredOn ||
      record.pluggyBillId !== entry.pluggyBillId ||
      record.billMonth !== entry.billMonth ||
      record.status !== entry.status)
  );
}

function canReplace(record: StoredRecord, entry: BankEntry): boolean {
  return (
    record.kind === entry.kind &&
    record.amountCents === entry.amountCents &&
    record.descriptionKey === entry.descriptionKey &&
    record.installmentNumber === (entry.installment?.number ?? null) &&
    closeDates(record.occurredOn, entry.occurredOn)
  );
}

// Count both sides before taking any pair. Greedy matching would let an
// ambiguous replacement escape into ordinary duplicate detection. An ID that
// was already missing may be an older, separate purchase, so the user decides.
function replacements(vanished: StoredRecord[], fresh: BankEntry[]) {
  const possibilities = new Map<BankEntry, StoredRecord[]>();
  const counts = new Map<StoredRecord, number>();
  for (const entry of fresh) {
    const records = vanished.filter((record) => canReplace(record, entry));
    possibilities.set(entry, records);
    for (const record of records)
      counts.set(record, (counts.get(record) ?? 0) + 1);
  }

  const pairs = new Map<StoredRecord, BankEntry>();
  const ambiguous = new Set<BankEntry>();
  for (const [entry, records] of possibilities) {
    const record = records[0];
    if (!record) continue;
    if (records.length === 1 && counts.get(record) === 1 && !record.missing)
      pairs.set(record, entry);
    else ambiguous.add(entry);
  }
  return { pairs, ambiguous };
}

type Purchase = {
  entries: BankEntry[];
  held: BankEntry[];
  siblings: StoredRecord[];
  blocked: boolean;
  deferred: boolean;
};

function byNumber(a: BankEntry, b: BankEntry): number {
  return (
    a.installment!.number - b.installment!.number ||
    a.pluggyTransactionId.localeCompare(b.pluggyTransactionId)
  );
}

// A lower ID can move a known parcel to another occurrence in the transform.
// Follow that displacement only within this parcel number.
function resolveSlot(
  entry: BankEntry,
  plans: Map<string, Purchase>,
  current: Map<StoredRecord, BankEntry>,
) {
  const { number, planKey } = entry.installment!;
  const seen = new Set<string>();
  let key = planKey;
  while (!seen.has(key)) {
    seen.add(key);
    const occupants = plans
      .get(key)
      ?.siblings.filter((r) => r.installmentNumber === number);
    if (!occupants?.length) return { key, occupied: false };
    if (occupants.length !== 1) break;
    const next = current.get(occupants[0]!)?.installment?.planKey;
    if (!next) break;
    key = next;
  }
  return { key, occupied: true };
}

function groupPurchases(
  records: StoredRecord[],
  current: Map<StoredRecord, BankEntry>,
  fresh: BankEntry[],
  ambiguous: Set<BankEntry>,
  deferred: Set<BankEntry>,
): Purchase[] {
  const plans = new Map<string, Purchase>();
  const singles: Purchase[] = [];
  function purchase(key: string | null): Purchase {
    const existing = key === null ? undefined : plans.get(key);
    if (existing) return existing;
    const item: Purchase = {
      entries: [],
      held: [],
      siblings: [],
      blocked: false,
      deferred: false,
    };
    if (key === null) singles.push(item);
    else plans.set(key, item);
    return item;
  }
  for (const record of records) {
    if (record.planKey !== null) purchase(record.planKey).siblings.push(record);
    const entry = current.get(record);
    // Without installment data, a held parcel cannot be compared with a plan.
    if (
      record.state === "conflict" &&
      entry &&
      (record.planKey === null || entry.installment)
    )
      purchase(record.planKey).held.push(withPlanKey(entry, record.planKey));
  }
  for (const entry of fresh) {
    const { key, occupied } = entry.installment
      ? resolveSlot(entry, plans, current)
      : { key: null, occupied: false };
    const group = purchase(key);
    group.entries.push(withPlanKey(entry, key));
    group.blocked ||= occupied || ambiguous.has(entry);
    group.deferred ||= deferred.has(entry);
  }
  const ordered: Purchase[] = [];
  for (const key of [...plans.keys()].sort()) {
    const group = plans.get(key)!;
    if (!group.entries.length && !group.held.length) continue;
    group.entries.sort(byNumber);
    ordered.push(group);
  }
  return [...ordered, ...singles];
}

export function parcelOperations(
  entries: BankEntry[],
  plan: AppPlan,
): Operation[] {
  const operations: Operation[] = [];
  for (const entry of entries) {
    const parcel = plan.parcels.find(
      (p) => p.number === entry.installment!.number,
    );
    if (parcel?.linked) return [{ type: "hold", entries }];
    operations.push(
      parcel
        ? { type: "link_parcel", installmentId: parcel.id, entry }
        : { type: "add_parcel", groupId: plan.groupId, entry },
    );
  }
  return operations;
}

function existingPlan(
  { entries, siblings, blocked }: Purchase,
  plans: AppPlan[],
): Operation[] {
  const hold: Operation = { type: "hold", entries };
  if (siblings.every(inactive))
    return [
      hold,
      {
        type: "dismiss",
        pluggyTransactionIds: entries.map((e) => e.pluggyTransactionId),
      },
    ];
  if (blocked || siblings.some((r) => r.state === "conflict")) return [hold];
  const ids = new Set(siblings.map((r) => r.installmentId));
  const [group, ...others] = plans.filter((plan) =>
    plan.parcels.some((parcel) => ids.has(parcel.id)),
  );
  return group && !others.length ? parcelOperations(entries, group) : [hold];
}

// Converting and linking compete for the same typed transaction.
function target({ candidate }: Match): string {
  return (candidate.type === "plan" ? "plan:" : "transaction:") + candidate.id;
}

function decidePurchase(
  group: Purchase,
  options: Match[],
  claims: Map<string, number>,
  plans: AppPlan[],
): Operation[] {
  const { entries, siblings, blocked } = group;
  const entry = entries[0];
  if (!entry) return [];
  if (siblings.length) return existingPlan(group, plans);
  const match = options[0];
  if (
    blocked ||
    options.length > 1 ||
    (match && (!match.clear || claims.get(target(match)) !== 1))
  )
    return [{ type: "hold", entries }];

  if (!match) {
    const category = { categoryId: null, subcategoryId: null };
    return entry.installment
      ? [
          {
            type: "create_plan",
            entries,
            totalAmountCents: planTotal(entries),
            category,
          },
        ]
      : [{ type: "create_transaction", entry, category }];
  }
  if (match.candidate.type === "plan") {
    const plan = plans.find((p) => p.groupId === match.candidate.id)!;
    return parcelOperations(entries, plan);
  }
  return [
    { type: "link_transaction", entry, transactionId: match.candidate.id },
  ];
}

function reconcilePurchases(
  groups: Purchase[],
  appEntries: AppEntry[],
  appPlans: AppPlan[],
): Operation[] {
  // Count all plausible claims before linking anything, including those
  // from existing conflicts which won't themselves produce an operation.
  const claims = new Map<string, number>();
  const choices = groups.map((group) => {
    const compete =
      !group.siblings.length ||
      group.held.length > 0 ||
      (group.blocked && !group.siblings.every(inactive));
    const options = compete
      ? matches([...group.held, ...group.entries], appEntries, appPlans)
      : [];
    for (const option of options) {
      const key = target(option);
      claims.set(key, (claims.get(key) ?? 0) + 1);
    }
    return { group, options };
  });
  return choices.flatMap(({ group, options }) =>
    group.deferred ? [] : decidePurchase(group, options, claims, appPlans),
  );
}

export function reconcile(input: {
  entries: BankEntry[];
  // Every ID the bank returned, including rows the transform skipped.
  present: Set<string>;
  // Only a settled item with a fully readable list proves that a purchase left
  // the bank or changed its ID. During a refresh, the list may be temporarily short.
  complete: boolean;
  records: StoredRecord[];
  appEntries: AppEntry[];
  appPlans: AppPlan[];
  windowStart: string;
}): Operation[] {
  const { present, complete, appEntries, appPlans, windowStart } = input;
  const records = [...input.records].sort((a, b) => a.id.localeCompare(b.id));
  const unseen = new Map(
    input.entries.map((entry) => [entry.pluggyTransactionId, entry]),
  );
  const current = new Map<StoredRecord, BankEntry>();
  const vanished: StoredRecord[] = [];
  const operations: Operation[] = [];

  for (const record of records) {
    const entry = unseen.get(record.pluggyTransactionId);
    if (!entry) {
      if (
        !present.has(record.pluggyTransactionId) &&
        record.occurredOn >= windowStart
      )
        vanished.push(record);
      continue;
    }
    current.set(record, entry);
    unseen.delete(record.pluggyTransactionId);
    if (needsUpdate(record, entry))
      operations.push({
        type: "update",
        recordId: record.id,
        entry: withPlanKey(entry, record.planKey),
      });
  }

  const fresh = [...unseen.values()].sort((a, b) =>
    a.pluggyTransactionId.localeCompare(b.pluggyTransactionId),
  );
  const { pairs, ambiguous } = replacements(vanished, fresh);
  // In a short list, the old ID may still be at the bank and the new one may be
  // a separate purchase. Leave the whole purchase for the next complete list.
  const deferred = new Set(complete ? [] : [...pairs.values(), ...ambiguous]);
  if (!complete) pairs.clear();
  for (const [record, entry] of pairs) {
    current.set(record, entry);
    unseen.delete(entry.pluggyTransactionId);
    operations.push({
      type: "replace_id",
      recordId: record.id,
      entry: withPlanKey(entry, record.planKey),
    });
  }
  const remaining = fresh.filter((entry) =>
    unseen.has(entry.pluggyTransactionId),
  );
  const groups = groupPurchases(
    records,
    current,
    remaining,
    ambiguous,
    deferred,
  );
  operations.push(...reconcilePurchases(groups, appEntries, appPlans));
  if (!complete) return operations;
  for (const record of vanished) {
    if (!record.missing && !pairs.has(record))
      operations.push({ type: "missing", recordId: record.id });
  }
  return operations;
}
