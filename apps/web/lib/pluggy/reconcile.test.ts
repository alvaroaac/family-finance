import { describe, expect, it } from "vitest";

import {
  findCandidates,
  reconcile,
  type AppEntry,
  type AppPlan,
  type Candidate,
  type Operation,
  type StoredRecord,
} from "./reconcile";
import type { BankEntry } from "./transform";

type Input = Parameters<typeof reconcile>[0];
const category = { categoryId: null, subcategoryId: null };
const date = "2032-02-27";
const fifthDay = "2032-03-03";
const sixthDay = "2032-03-04";

function bank(id: string, changes: Partial<BankEntry> = {}): BankEntry {
  return {
    pluggyTransactionId: id,
    pluggyBillId: null,
    status: "PENDING",
    kind: "expense",
    amountCents: 700,
    occurredOn: date,
    billMonth: "2032-02",
    description: "Fictional Shop",
    descriptionKey: "shop",
    installment: null,
    ...changes,
  };
}

function parcel(
  number: number,
  planKey = "p",
  amountCents = 700,
  id = planKey + number,
) {
  return bank(id, {
    installment: { number, count: 6, purchasedOn: date, planKey },
    occurredOn: "2032-04-01",
    amountCents,
  });
}

function stored(
  entry: BankEntry,
  changes: Partial<StoredRecord> = {},
): StoredRecord {
  const { installment, description, ...facts } = entry;
  const id = entry.pluggyTransactionId;
  return {
    ...facts,
    id: "record-" + id,
    state: "linked",
    planKey: installment?.planKey ?? null,
    installmentNumber: installment?.number ?? null,
    transactionId: installment || changes.state ? null : "app-" + id,
    installmentId: installment && !changes.state ? "part-" + id : null,
    verified: false,
    missing: false,
    ...changes,
  };
}

function app(id: string, changes: Partial<AppEntry> = {}): AppEntry {
  return {
    id,
    kind: "expense",
    amountCents: 700,
    occurredOn: date,
    description: "Typed text",
    linked: false,
    ...changes,
  };
}

function part(number: number, amountCents = 700, linked = false) {
  return {
    id: "part-p" + number,
    number,
    amountCents,
    dueMonth: "2032-06",
    linked,
  };
}

function plan(changes: Partial<AppPlan> = {}): AppPlan {
  return {
    groupId: "group",
    description: "Typed text",
    purchasedOn: fifthDay,
    installmentCount: 6,
    totalAmountCents: 4200,
    linked: false,
    parcels: [part(1), part(2)],
    ...changes,
  };
}

function hold(...entries: BankEntry[]): Operation {
  return { type: "hold", entries };
}

// Apply the record and link changes visible to the next reconciliation.
// A missing linked row here models an entry protected from removal.
function apply(input: Input, operations: Operation[]): Input {
  const next = structuredClone(input);
  const { records, appEntries, appPlans } = next;
  function add(group: AppPlan, entry: BankEntry) {
    const id = "new-" + entry.pluggyTransactionId;
    group.parcels.push({
      id,
      number: entry.installment!.number,
      amountCents: entry.amountCents,
      dueMonth: entry.billMonth,
      linked: true,
    });
    records.push(stored(entry, { installmentId: id }));
  }
  for (const op of operations) {
    switch (op.type) {
      case "update":
      case "replace_id": {
        const record = records.find((r) => r.id === op.recordId)!;
        const {
          id,
          state,
          transactionId,
          installmentId,
          verified,
          planKey,
          installmentNumber,
        } = record;
        Object.assign(
          record,
          stored(op.entry, {
            id,
            state,
            transactionId,
            installmentId,
            verified,
            planKey,
            installmentNumber,
          }),
        );
        break;
      }
      case "missing": {
        const index = records.findIndex((r) => r.id === op.recordId);
        if (records[index]!.state === "conflict") records.splice(index, 1);
        else records[index]!.missing = true;
        break;
      }
      case "hold":
        for (const entry of op.entries)
          records.push(stored(entry, { state: "conflict" }));
        break;
      case "dismiss":
        for (const id of op.pluggyTransactionIds)
          records.find((r) => r.pluggyTransactionId === id)!.state =
            "dismissed";
        break;
      case "link_transaction":
        appEntries.find((a) => a.id === op.transactionId)!.linked = true;
        records.push(
          stored(op.entry, { transactionId: op.transactionId, verified: true }),
        );
        break;
      case "create_transaction": {
        const record = stored(op.entry);
        appEntries.push({
          ...op.entry,
          id: record.transactionId!,
          linked: true,
        });
        records.push(record);
        break;
      }
      case "link_parcel": {
        const group = appPlans.find((p) =>
          p.parcels.some((i) => i.id === op.installmentId),
        )!;
        group.linked = true;
        group.parcels.find((i) => i.id === op.installmentId)!.linked = true;
        records.push(
          stored(op.entry, { installmentId: op.installmentId, verified: true }),
        );
        break;
      }
      case "add_parcel":
        add(appPlans.find((p) => p.groupId === op.groupId)!, op.entry);
        break;
      case "create_plan": {
        const first = op.entries[0]!;
        const group = plan({
          groupId: "new-" + first.installment!.planKey,
          linked: true,
          description: first.description,
          purchasedOn: first.installment!.purchasedOn,
          installmentCount: first.installment!.count,
          totalAmountCents: op.totalAmountCents,
          parcels: [],
        });
        appPlans.push(group);
        for (const entry of op.entries) add(group, entry);
        break;
      }
      case "convert_transaction":
        throw new Error("Only the user can convert a purchase");
    }
  }
  return next;
}

function check(
  input: Partial<Input>,
  expected: Operation[],
  candidates?: Candidate[],
) {
  const state: Input = {
    entries: [],
    present: new Set(input.entries?.map((e) => e.pluggyTransactionId)),
    complete: true,
    records: [],
    appEntries: [],
    appPlans: [],
    windowStart: date,
    ...input,
  };
  const before = structuredClone(state);
  const shuffled = structuredClone(state);
  shuffled.entries.reverse();
  shuffled.records.reverse();
  shuffled.appEntries.reverse();
  shuffled.appPlans.reverse();
  for (const group of shuffled.appPlans) group.parcels.reverse();

  const operations = reconcile(state);
  expect(operations).toEqual(expected);
  expect(reconcile(shuffled)).toEqual(operations);
  expect(reconcile(apply(state, operations))).toEqual([]);
  if (candidates) {
    for (const { entries, appEntries, appPlans } of [state, shuffled])
      expect(findCandidates(entries, appEntries, appPlans)).toEqual(candidates);
  }
  expect(state).toEqual(before);
}

describe("known IDs", () => {
  const original = bank("known");
  const record = stored(original);

  it("ignores unchanged facts, description keys and shifted occurrence keys", () => {
    check(
      {
        entries: [
          original,
          bank("text", { descriptionKey: "renamed" }),
          parcel(1, "q", 700, "p1"),
        ],
        records: [record, stored(bank("text")), stored(parcel(1))],
      },
      [],
    );
  });

  it.each([
    { amountCents: 701 },
    { occurredOn: fifthDay },
    { pluggyBillId: "closed" },
    { status: "POSTED" as const },
    { billMonth: "2032-03" },
  ])("updates changed bank facts %o", (changes) => {
    const entry = bank("known", changes);
    check({ entries: [entry], records: [record] }, [
      { type: "update", recordId: record.id, entry },
    ]);
  });

  it("updates a returning entry even with identical facts", () => {
    check({ entries: [original], records: [{ ...record, missing: true }] }, [
      { type: "update", recordId: record.id, entry: original },
    ]);
  });

  it("keeps a stored single purchase outside a newly computed plan on update", () => {
    const entry = parcel(1, "p", 701, "known");
    check({ entries: [entry], records: [record] }, [
      {
        type: "update",
        recordId: record.id,
        entry: { ...entry, installment: null },
      },
    ]);
  });

  it("leaves dismissed and user-deleted entries alone even if changed", () => {
    check(
      {
        entries: [
          bank("known", { amountCents: 801 }),
          bank("gone", { status: "POSTED" }),
        ],
        records: [
          stored(original, { state: "dismissed" }),
          stored(bank("gone"), { transactionId: null }),
        ],
        appEntries: [app("typed")],
      },
      [],
    );
  });

  it("updates a changed conflict under its stored key and leaves an unchanged conflict held", () => {
    check(
      {
        entries: [original, parcel(1, "q", 701, "p1")],
        records: [
          stored(original, { state: "conflict" }),
          stored(parcel(1), { state: "conflict" }),
        ],
      },
      [{ type: "update", recordId: "record-p1", entry: parcel(1, "p", 701) }],
    );
  });
});

describe("single purchases", () => {
  const entry = bank("new");
  const create: Operation = { type: "create_transaction", entry, category };

  it("links the only exact unlinked match by kind across leap day at five calendar days", () => {
    check(
      {
        entries: [entry],
        appEntries: [
          app("other", { kind: "income" }),
          app("busy", { linked: true }),
          app("typed", { occurredOn: fifthDay }),
        ],
      },
      [{ type: "link_transaction", transactionId: "typed", entry }],
      [{ type: "transaction", id: "typed" }],
    );
  });

  it("creates with an empty category outside either tolerance", () => {
    check(
      {
        entries: [entry],
        appEntries: [
          app("late", { occurredOn: sixthDay }),
          app("far", { amountCents: 689 }),
        ],
      },
      [create],
      [],
    );
  });

  it("holds a ten-cent difference even with just one candidate", () => {
    check(
      {
        entries: [entry],
        appEntries: [app("near", { amountCents: 710, occurredOn: fifthDay })],
      },
      [hold(entry)],
      [{ type: "transaction", id: "near" }],
    );
  });

  it("offers every plausible candidate and never prefers an exact match among several", () => {
    check(
      {
        entries: [entry],
        appEntries: [app("z"), app("a", { amountCents: 690 }), app("b")],
      },
      [hold(entry)],
      ["a", "b", "z"].map((id) => ({ type: "transaction", id })),
    );
  });

  it("holds all competitors even when only one is exact", () => {
    const other = bank("other", { amountCents: 701 });
    check({ entries: [entry, other], appEntries: [app("typed")] }, [
      hold(entry),
      hold(other),
    ]);
  });

  it("keeps existing conflicts in competition without holding them again", () => {
    const other = bank("other");
    check(
      {
        entries: [entry, other],
        records: [stored(other, { state: "conflict" })],
        appEntries: [app("typed")],
      },
      [hold(entry)],
    );
  });

  it("links a refund only to income", () => {
    const refund = bank("refund", { kind: "income" });
    check(
      {
        entries: [refund],
        appEntries: [app("expense"), app("credit", { kind: "income" })],
        appPlans: [plan()],
      },
      [{ type: "link_transaction", entry: refund, transactionId: "credit" }],
      [{ type: "transaction", id: "credit" }],
    );
  });
});

describe("plans", () => {
  const first = parcel(1);
  const second = parcel(2, "p", 740);
  const entries = [first, second];
  const match = plan({ parcels: [part(2, 740), part(1)] });
  const links: Operation[] = [
    { type: "link_parcel", entry: first, installmentId: "part-p1" },
    { type: "link_parcel", entry: second, installmentId: "part-p2" },
  ];

  it("links each received number on an exact plan within five purchase days", () => {
    check({ entries, appPlans: [match] }, links, [
      { type: "plan", id: "group" },
    ]);
  });

  it("accepts a normalized description even six purchase days apart", () => {
    check(
      {
        entries,
        appPlans: [
          {
            ...match,
            purchasedOn: sixthDay,
            description: " Fictional   Shop ",
          },
        ],
      },
      links,
      [{ type: "plan", id: "group" }],
    );
  });

  it("holds the same description 32 purchase days apart, links at 31", () => {
    const description = "Fictional Shop";
    const candidates: Candidate[] = [{ type: "plan", id: "group" }];
    check(
      {
        entries,
        appPlans: [{ ...match, purchasedOn: "2032-01-27", description }],
      },
      links,
      candidates,
    );
    check(
      {
        entries,
        appPlans: [{ ...match, purchasedOn: "2032-01-26", description }],
      },
      [hold(...entries)],
      candidates,
    );
  });

  it("holds one conflict for near amounts or insufficient purchase evidence", () => {
    const near = plan({
      groupId: "near",
      parcels: [part(2, 730), part(1, 710)],
    });
    const far = { ...match, purchasedOn: sixthDay };
    for (const candidate of [near, far])
      check(
        { entries, appPlans: [candidate] },
        [hold(...entries)],
        [{ type: "plan", id: candidate.groupId }],
      );
    check(
      { entries, appPlans: [near, match] },
      [hold(...entries)],
      [
        { type: "plan", id: "group" },
        { type: "plan", id: "near" },
      ],
    );
  });

  it("excludes linked, incomplete, wrong-count and mismatched plans and income conversions", () => {
    check(
      {
        entries,
        appPlans: [
          { ...match, linked: true },
          { ...match, installmentCount: 5 },
          plan({ parcels: [part(2, 740)] }),
          plan({ parcels: [part(1, 740), part(2)] }),
          plan({ parcels: [part(1), part(2, 751)] }),
          plan({ parcels: [part(1, 700, true), part(2, 740)] }),
        ],
        appEntries: [app("income", { kind: "income", amountCents: 1440 })],
      },
      [{ type: "create_plan", entries, totalAmountCents: 1440, category }],
      [],
    );
  });

  it("adds rounded average cents only for numbers before the first received parcel", () => {
    const partial = [parcel(3), parcel(5, "p", 701)];
    check(
      { entries: partial },
      [
        {
          type: "create_plan",
          entries: partial,
          totalAmountCents: 2803,
          category,
        },
      ],
      [],
    );
  });

  it("offers conversion by purchase date and estimated total, never converts automatically", () => {
    const partial = [parcel(3), parcel(5, "p", 701)];
    check(
      {
        entries: partial,
        appEntries: [
          app("typed", { amountCents: 2803, occurredOn: fifthDay }),
          app("late", { amountCents: 2803, occurredOn: sixthDay }),
          app("busy", { amountCents: 2803, linked: true }),
          app("wrong", { amountCents: 1401 }),
        ],
      },
      [hold(...partial)],
      [{ type: "convert", id: "typed" }],
    );
  });

  it("returns both plan and conversion choices", () => {
    check(
      {
        entries,
        appPlans: [match],
        appEntries: [app("typed", { amountCents: 1440 })],
      },
      [hold(...entries)],
      [
        { type: "plan", id: "group" },
        { type: "convert", id: "typed" },
      ],
    );
  });

  it("holds a typed purchase's single and conversion competitors together", () => {
    const single = bank("single", { amountCents: 1440 });
    check(
      {
        entries: [...entries, single],
        appEntries: [app("typed", { amountCents: 1440 })],
      },
      [hold(...entries), hold(single)],
    );
  });

  it("counts both new and already held plans as competitors", () => {
    const other = parcel(1, "q");
    check({ entries: [first, other], appPlans: [plan()] }, [
      hold(first),
      hold(other),
    ]);
    check(
      {
        entries: [first, other],
        records: [stored(first, { state: "conflict" })],
        appPlans: [plan()],
      },
      [hold(other)],
    );
  });

  it("finds an existing group by a live sibling and links or adds by number", () => {
    const third = parcel(3);
    check(
      {
        entries: [first, second, third],
        records: [stored(first)],
        appPlans: [
          plan({
            groupId: "existing",
            linked: true,
            parcels: [part(1, 700, true), part(2, 740)],
          }),
        ],
      },
      [links[1]!, { type: "add_parcel", entry: third, groupId: "existing" }],
    );
  });

  it("holds a new parcel when its slot is linked or its group is unclear", () => {
    const group = plan({
      linked: true,
      parcels: [part(1, 700, true), part(2, 740, true)],
    });
    const other = { ...group, groupId: "other", parcels: [part(3)] };
    const siblings = [stored(first), stored(parcel(3))];
    for (const [records, appPlans] of [
      [[stored(first)], [group]],
      [[stored(first)], []],
      [siblings, [{ ...group, parcels: [part(1, 700, true)] }, other]],
    ] as [StoredRecord[], AppPlan[]][])
      check(
        {
          entries: [first, second, parcel(3)].slice(0, records.length + 1),
          records,
          appPlans,
        },
        [hold(second)],
      );
  });

  it("holds a new parcel while another parcel of a live plan is in conflict", () => {
    const third = parcel(3);
    check(
      {
        entries: [first, second, third],
        records: [stored(first), stored(second, { state: "conflict" })],
        appPlans: [plan({ linked: true, parcels: [part(1, 700, true)] })],
      },
      [hold(third)],
    );
  });

  it("keeps working when a known parcel loses its installment data", () => {
    for (const changes of [{}, { state: "conflict" as const }]) {
      const entry = { ...first, installment: null, status: "POSTED" as const };
      check(
        {
          entries: [entry],
          records: [stored(first, changes)],
          appEntries: [app("typed")],
        },
        [{ type: "update", recordId: "record-p1", entry }],
      );
    }
  });

  it("skips a held parcel without installment data when comparing its plan", () => {
    const changed = { ...second, installment: null };
    check(
      {
        entries: [first, changed, parcel(3)],
        records: entries.map((entry) => stored(entry, { state: "conflict" })),
      },
      [hold(parcel(3))],
    );
  });

  it("extends an existing conflict without holding the known parcels again", () => {
    check({ entries, records: [stored(first, { state: "conflict" })] }, [
      hold(second),
    ]);
  });

  it("counts the full held plan when another purchase competes for its conversion", () => {
    const typed = app("typed", { amountCents: 1440 });
    const single = bank("single", { amountCents: 1440 });
    check(
      {
        entries: [...entries, single],
        records: [stored(first, { state: "conflict" })],
        appEntries: [typed],
      },
      [hold(second), hold(single)],
    );
  });

  it("uses a live sibling even if an earlier parcel was deleted", () => {
    const third = parcel(3);
    check(
      {
        entries: [...entries, third],
        records: [stored(first, { installmentId: null }), stored(second)],
        appPlans: [plan({ linked: true, parcels: [part(2, 740, true)] })],
      },
      [{ type: "add_parcel", groupId: "group", entry: third }],
    );
  });

  it("holds then dismisses new parcels of deleted or dismissed plans", () => {
    for (const record of [
      stored(first, { state: "dismissed" }),
      stored(first, { installmentId: null }),
    ])
      check({ entries, records: [record], appPlans: [match] }, [
        hold(second),
        { type: "dismiss", pluggyTransactionIds: ["p2"] },
      ]);
  });

  it("follows displaced occurrences at the same number through multiple known IDs", () => {
    const fresh = parcel(1, "p", 700, "a");
    const resolved = parcel(1, "r", 700, "a");
    check(
      {
        entries: [
          fresh,
          parcel(1, "q", 700, "p1"),
          parcel(1, "r", 700, "q1"),
          second,
        ],
        records: [stored(first), stored(parcel(1, "q")), stored(second)],
      },
      [
        {
          type: "create_plan",
          entries: [resolved],
          totalAmountCents: 700,
          category,
        },
      ],
    );
  });

  it("holds an occupied slot instead of reusing it", () => {
    const duplicate = parcel(1, "p", 700, "duplicate");
    check(
      {
        entries: [first, duplicate],
        records: [stored(first)],
        appPlans: [plan({ linked: true, parcels: [part(1, 700, true)] })],
      },
      [hold(duplicate)],
    );
  });

  it("keeps an occupied slot dismissed when the entire plan is gone", () => {
    const duplicate = parcel(1, "p", 710, "duplicate");
    check(
      {
        entries: [duplicate],
        records: [stored(first, { state: "dismissed", missing: true })],
      },
      [
        hold(duplicate),
        { type: "dismiss", pluggyTransactionIds: ["duplicate"] },
      ],
    );
  });
});

describe("vanished records", () => {
  const old = bank("old");
  const fresh = bank("fresh", { occurredOn: fifthDay, status: "POSTED" });
  const missing: Operation = { type: "missing", recordId: "record-old" };

  it("replaces at both inclusive boundaries before looking for app duplicates, preserving identity", () => {
    for (const record of [
      stored(old, { verified: true }),
      stored(old, { state: "conflict" }),
      stored(old, { state: "dismissed" }),
    ]) {
      check(
        { entries: [fresh], records: [record], appEntries: [app("typed")] },
        [{ type: "replace_id", recordId: record.id, entry: fresh }],
      );
    }
  });

  it("asks about a possible replacement for an ID that was already missing", () => {
    for (const changes of [{}, { transactionId: null }])
      check(
        {
          entries: [fresh],
          records: [stored(old, { missing: true, ...changes })],
        },
        [hold(fresh)],
      );
  });

  it("uses the stored plan key on replacement", () => {
    check({ entries: [parcel(2, "q")], records: [stored(parcel(2))] }, [
      {
        type: "replace_id",
        recordId: "record-p2",
        entry: parcel(2, "p", 700, "q2"),
      },
    ]);
  });

  it("does not replace across parcel numbers", () => {
    const entry = parcel(2, "q");
    check({ entries: [entry], records: [stored(parcel(1))] }, [
      {
        type: "create_plan",
        entries: [entry],
        totalAmountCents: 1400,
        category,
      },
      { type: "missing", recordId: "record-p1" },
    ]);
  });

  it.each([
    { amountCents: 701 },
    { kind: "income" as const },
    { descriptionKey: "different" },
    { occurredOn: sixthDay },
  ])("requires replacement evidence %o", (changes) => {
    const entry = bank("another", changes);
    check({ entries: [entry], records: [stored(old)] }, [
      { type: "create_transaction", entry, category },
      missing,
    ]);
  });

  it("excludes older records from both missing and replacement", () => {
    check(
      { entries: [fresh], records: [stored(old)], windowStart: "2032-02-28" },
      [{ type: "create_transaction", entry: fresh, category }],
    );
  });

  it("never replaces or removes a record the transform skipped", () => {
    check(
      {
        entries: [fresh],
        present: new Set(["old", "fresh"]),
        records: [stored(old)],
      },
      [{ type: "create_transaction", entry: fresh, category }],
    );
  });

  it("neither replaces nor removes a record from an incomplete list", () => {
    const lost = stored(bank("lost", { amountCents: 400 }));
    const unrelated = bank("unrelated", { descriptionKey: "unrelated" });
    check(
      {
        entries: [fresh, unrelated],
        records: [stored(old), lost],
        complete: false,
      },
      [{ type: "create_transaction", entry: unrelated, category }],
    );
  });

  it("keeps a dismissed decision away from a lookalike in an incomplete list", () => {
    const records = [stored(old, { state: "dismissed" })];
    check({ entries: [fresh], records, complete: false }, []);
    check({ entries: [old, fresh], records }, [
      { type: "create_transaction", entry: fresh, category },
    ]);
  });

  it("waits for a complete list before asking about an ambiguous replacement", () => {
    const records = [stored(old), stored(bank("prior"))];
    check({ entries: [fresh], records, complete: false }, []);
  });

  it("defers a whole plan with a possible replacement in an incomplete list", () => {
    check(
      {
        entries: [parcel(1, "q"), parcel(2, "q")],
        records: [stored(parcel(1))],
        complete: false,
      },
      [],
    );
  });

  it("never replaces a present record or repeats a missing mark", () => {
    check(
      {
        entries: [fresh, old],
        records: [
          stored(old),
          stored(bank("missing", { amountCents: 800 }), { missing: true }),
        ],
      },
      [{ type: "create_transaction", entry: fresh, category }],
    );
  });

  it("holds every ambiguous replacement even with a clear app match", () => {
    const other = bank("other", { occurredOn: "2032-02-23" });
    check(
      {
        entries: [fresh, other],
        records: [stored(old)],
        appEntries: [app("typed", { occurredOn: fifthDay })],
      },
      [hold(fresh), hold(other), missing],
    );
  });

  it("holds a new ID that could replace two records and marks both missing", () => {
    check({ entries: [fresh], records: [stored(old), stored(bank("prior"))] }, [
      hold(fresh),
      missing,
      { type: "missing", recordId: "record-prior" },
    ]);
  });

  it("keeps ambiguous parcel replacements with their respective plans", () => {
    const a = [parcel(1, "a"), parcel(2, "a")];
    const b = parcel(1, "b");
    check(
      { entries: [b, ...a], records: [stored(parcel(1))], appPlans: [plan()] },
      [hold(...a), hold(b), { type: "missing", recordId: "record-p1" }],
    );
  });

  it("keeps a replacement in conflict while it competes with another single", () => {
    const other = bank("other", { descriptionKey: "other" });
    check(
      {
        entries: [fresh, other],
        records: [stored(old, { state: "conflict" })],
        appEntries: [app("typed")],
      },
      [
        { type: "replace_id", recordId: "record-old", entry: fresh },
        hold(other),
      ],
    );
  });

  it("orders updates, replacements, plans, singles and missing operations even with shuffled inputs", () => {
    const changed = bank("z", { amountCents: 901 });
    const single = bank("a", { amountCents: 200 });
    const group = [parcel(1), parcel(2)];
    check(
      {
        entries: [single, fresh, ...group, changed],
        records: [
          stored(old),
          stored(bank("lost", { amountCents: 400 })),
          stored(bank("z")),
        ],
      },
      [
        { type: "update", recordId: "record-z", entry: changed },
        { type: "replace_id", recordId: "record-old", entry: fresh },
        {
          type: "create_plan",
          entries: group,
          totalAmountCents: 1400,
          category,
        },
        { type: "create_transaction", entry: single, category },
        { type: "missing", recordId: "record-lost" },
      ],
    );
  });
});
