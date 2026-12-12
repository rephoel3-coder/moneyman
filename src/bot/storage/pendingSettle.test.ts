import { CompanyTypes } from "israeli-bank-scrapers";
import { TransactionStatuses } from "israeli-bank-scrapers/lib/transactions.js";
import { transactionRow } from "../../utils/tests.js";
import type { TransactionRow } from "../../types.js";
import {
  amountOf,
  dayOf,
  planPendingSettlement,
  type SheetPendingRow,
} from "./pendingSettle.js";

// Israeli midnight as the bank reports it
const at = (d: string) => `${d}T22:00:00.000Z`;
const day = (d: string) => dayOf(at(d));

let n = 0;
function pendingRow(
  date: string,
  amount: number,
  desc: string,
  extra: Partial<SheetPendingRow<string>> = {},
): SheetPendingRow<string> {
  const hash = `${at(date)}_${amount}_${desc}__pagi_511323`;
  return {
    key: `row${++n}`,
    account: "511323",
    companyId: CompanyTypes.pagi,
    amount,
    day: day(date),
    hash,
    hasComment: false,
    ...extra,
  };
}
function tx(
  date: string,
  amount: number,
  desc: string,
  status = TransactionStatuses.Completed,
): TransactionRow {
  const hash = `${at(date)}_${amount}_${desc}__pagi_511323`;
  return transactionRow({
    date: at(date),
    processedDate: at(date),
    chargedAmount: amount,
    originalAmount: amount,
    description: desc,
    status,
    account: "511323",
    companyId: CompanyTypes.pagi,
    hash,
    uniqueId: `u-${hash}`,
  });
}

describe("dayOf / amountOf", () => {
  it("reads ISO timestamps and both sheet date forms as the same local day", () => {
    expect(dayOf("2026-12-07T22:00:00.000Z")).toBe(dayOf("2026-12-08"));
    expect(dayOf("08/12/2026")).toBe(dayOf("2026-12-08"));
    expect(dayOf("nonsense")).toBeNaN();
  });
  it("reads sheet amounts", () => {
    expect(amountOf("-1,180.00")).toBe(-1180);
    expect(amountOf(-263.12)).toBe(-263.12);
    expect(amountOf("")).toBeNaN();
  });
});

describe("planPendingSettlement", () => {
  // The real case of 8-9 Dec 2026: 8 pending rows, then the bank reports the
  // same 8 as completed a day later under other names.
  const pending = [
    pendingRow("2026-12-07", -263.12, "העברה מחשבון לחשבון"),
    pendingRow("2026-12-07", -263.12, "העברה מחשבון לחשבון"),
    pendingRow("2026-12-07", 10000, "העברה מחשבון לחשבון"),
    pendingRow("2026-12-07", -551.63, "העברה מיידית"),
    pendingRow("2026-12-07", -551.63, "העברה מיידית"),
    pendingRow("2026-12-07", -151.63, "העברה מיידית"),
    pendingRow("2026-12-08", -1234.16, "108הלואה-תשל"),
    pendingRow("2026-12-08", 200, "זיכוי מידי"),
  ];
  const completed = [
    tx("2026-12-08", 10000, "משכורת"),
    tx("2026-12-08", 200, "זיכוי מיידי"),
    tx("2026-12-08", -151.63, "העברה מהחשבון"),
    tx("2026-12-08", -263.12, "העברה מהחשבון"),
    tx("2026-12-08", -263.12, "העברה מהחשבון"),
    tx("2026-12-08", -551.63, "העברה מהחשבון"),
    tx("2026-12-08", -551.63, "העברה מהחשבון"),
    tx("2026-12-08", -1234.16, "108 הלואה-תשלום"),
    // unrelated, must just be added
    tx("2026-12-08", 144, ") חינוך עם חיוך"),
    tx("2026-12-08", 2050, 'זיכוי מבל"ל מחיים אריה לייטנע'),
  ];

  it("settles each pending row with its completed version, one to one", () => {
    const plan = planPendingSettlement(
      pending,
      completed,
      new Set(),
      day("2026-12-09"),
    );
    expect(plan.settle).toHaveLength(8);
    expect(plan.stale).toEqual([]);
    const used = plan.settle.map((s) => s.tx);
    expect(new Set(used).size).toBe(8); // no transaction used twice
    for (const { key, tx: t } of plan.settle) {
      expect(t.chargedAmount).toBe(pending.find((p) => p.key === key)!.amount);
    }
    // two genuine 263.12 transfers settle two rows, not one
    expect(used.filter((t) => t.chargedAmount === -263.12)).toHaveLength(2);
    expect(used.some((t) => t.chargedAmount === 144)).toBe(false);
  });

  it("leaves a row alone while the bank still reports it as pending", () => {
    const p = pendingRow("2026-12-09", -263.12, "העברה מיידית");
    const still = tx(
      "2026-12-09",
      -263.12,
      "העברה מיידית",
      TransactionStatuses.Pending,
    );
    // a different, older completed 263.12 must not settle it
    const other = tx("2026-12-09", -263.12, "העברה מהחשבון");
    const plan = planPendingSettlement(
      [p],
      [still, other],
      new Set([p.hash]),
      day("2026-12-12"),
    );
    expect(plan).toEqual({ settle: [], stale: [] });
  });

  it("removes a pending row whose completed version is already in the sheet (an existing double)", () => {
    const p = pendingRow("2026-12-07", -551.63, "העברה מיידית");
    const done = tx("2026-12-08", -551.63, "העברה מהחשבון");
    const earlier = tx("2026-12-01", -10, "earlier in the scrape window");
    const plan = planPendingSettlement(
      [p],
      [earlier, done],
      new Set([done.hash, earlier.hash]),
      day("2026-12-12"),
    );
    expect(plan.settle).toEqual([]);
    expect(plan.stale).toEqual([p.key]);
  });

  it("keeps a recent unmatched row, a commented one, and one older than this run's scrape", () => {
    const recent = pendingRow("2026-12-11", -50, "העברה מיידית");
    const commented = pendingRow("2026-12-01", -60, "העברה מיידית", {
      hasComment: true,
    });
    const old = pendingRow("2026-11-01", -70, "העברה מיידית");
    const anyTx = tx("2026-11-20", -1, "something");
    const plan = planPendingSettlement(
      [recent, commented, old],
      [anyTx],
      new Set([anyTx.hash]),
      day("2026-12-12"),
    );
    expect(plan).toEqual({ settle: [], stale: [] });
  });

  it("only matches the same account, the exact amount and a few days' window", () => {
    const p = pendingRow("2026-12-01", -100, "העברה מיידית");
    const otherAccount = { ...tx("2026-12-02", -100, "x"), account: "631332" };
    const otherAmount = tx("2026-12-02", -100.01, "y");
    const tooLate = tx("2026-12-10", -100, "z");
    const plan = planPendingSettlement(
      [p],
      [otherAccount, otherAmount, tooLate],
      new Set(),
      day("2026-12-03"),
    );
    expect(plan.settle).toEqual([]);
  });

  it("replaces a pending row the bank renamed while still pending", () => {
    const p = pendingRow("2026-12-10", -263.12, "העברה מיידית");
    const renamed = tx(
      "2026-12-10",
      -263.12,
      "העברה מחשבון לחשבון",
      TransactionStatuses.Pending,
    );
    const plan = planPendingSettlement(
      [p],
      [renamed],
      new Set(),
      day("2026-12-11"),
    );
    expect(plan.settle).toEqual([{ key: p.key, tx: renamed }]);
  });
});
