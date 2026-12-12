import type { TransactionRow } from "../../types.js";
import { TransactionStatuses } from "israeli-bank-scrapers/lib/transactions.js";

/**
 * Pending bank rows are saved so the running balance matches the bank. When
 * such a transaction settles, the bank reports it again as "completed", often
 * a day later and under a different description (e.g. "העברה מיידית" becomes
 * "העברה מהחשבון"), so its hash differs and it used to be added as a second
 * row. This module decides, without touching the sheet, which pending row each
 * newly completed transaction settles, and which pending rows the bank has
 * dropped.
 */

/** A pending row already in the sheet. `key` is whatever the caller uses to find the row again. */
export interface SheetPendingRow<K> {
  key: K;
  account: string;
  companyId: string;
  amount: number;
  /** Days since the epoch, local calendar day (see `dayOf`). */
  day: number;
  hash: string;
  /** A user comment on the row: such a row is never removed automatically. */
  hasComment: boolean;
}

export interface SettlePlan<K> {
  /** Pending row -> the transaction (usually its completed version) that replaces it in place. */
  settle: Array<{ key: K; tx: TransactionRow }>;
  /** Pending rows the bank no longer reports, with no completed match: removed. */
  stale: Array<K>;
}

/** How many days after the pending date a completed transaction may appear. */
export const SETTLE_DAYS_AFTER = 5;
/** ...and before (the bank sometimes back-dates the completed one by a day). */
export const SETTLE_DAYS_BEFORE = 1;
/** A pending row is only removed as stale once it is at least this old. */
export const STALE_AFTER_DAYS = 3;

/**
 * Calendar day of an ISO timestamp or a sheet date (yyyy-MM-dd or dd/MM/yyyy).
 * Israeli midnight is 21:00/22:00Z the day before, so rounding to the nearest
 * UTC day gives the local day for both forms. NaN when unreadable.
 */
export function dayOf(value: string): number {
  const s = String(value ?? "").trim();
  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  const ms = dmy ? Date.UTC(+dmy[3], +dmy[2] - 1, +dmy[1]) : Date.parse(s);
  return Number.isFinite(ms) ? Math.round(ms / 864e5) : NaN;
}

/** Amount as the sheet shows it ("-1,180.00") or as a number. NaN when unreadable. */
export function amountOf(value: unknown): number {
  if (typeof value === "number") return value;
  const n = Number(String(value ?? "").replace(/[,\s₪]/g, ""));
  return String(value ?? "").trim() === "" ? NaN : n;
}

const sameAmount = (a: number, b: number) => Math.abs(a - b) < 0.005;
const idsOf = (tx: TransactionRow) => [tx.hash, tx.uniqueId].filter(Boolean);

export function planPendingSettlement<K>(
  pendingRows: Array<SheetPendingRow<K>>,
  incoming: Array<TransactionRow>,
  existingHashes: Set<string>,
  today: number,
): SettlePlan<K> {
  // The bank still reports these as pending: those rows stay as they are.
  const stillPending = new Set(
    incoming
      .filter((tx) => tx.status === TransactionStatuses.Pending)
      .flatMap(idsOf),
  );

  // Transactions not yet in the sheet: candidates to replace a pending row.
  // Mostly the completed version; also a pending one the bank renamed.
  const candidates = incoming.filter(
    (tx) =>
      !idsOf(tx).some((id) => existingHashes.has(id)) &&
      Number.isFinite(dayOf(tx.date)),
  );

  // Earliest day this run scraped, per account: older rows can't be judged.
  const firstDay = new Map<string, number>();
  for (const tx of incoming) {
    const k = `${tx.companyId}|${tx.account}`;
    const d = dayOf(tx.date);
    if (Number.isFinite(d) && !(d >= (firstDay.get(k) ?? Infinity)))
      firstDay.set(k, d);
  }

  const used = new Set<TransactionRow>();
  const plan: SettlePlan<K> = { settle: [], stale: [] };
  const open = pendingRows
    .filter((r) => !stillPending.has(r.hash))
    .filter((r) => Number.isFinite(r.amount) && Number.isFinite(r.day))
    .sort((a, b) => a.day - b.day);

  for (const row of open) {
    let best: TransactionRow | undefined;
    let bestGap = Infinity;
    for (const tx of candidates) {
      if (used.has(tx)) continue;
      if (tx.account !== row.account || tx.companyId !== row.companyId)
        continue;
      if (!sameAmount(tx.chargedAmount, row.amount)) continue;
      const gap = dayOf(tx.date) - row.day;
      if (gap < -SETTLE_DAYS_BEFORE || gap > SETTLE_DAYS_AFTER) continue;
      if (Math.abs(gap) < bestGap) {
        best = tx;
        bestGap = Math.abs(gap);
      }
    }
    if (best) {
      used.add(best);
      plan.settle.push({ key: row.key, tx: best });
      continue;
    }
    // No completed match and the bank no longer lists it as pending.
    const from = firstDay.get(`${row.companyId}|${row.account}`);
    if (
      from !== undefined &&
      row.day >= from &&
      today - row.day >= STALE_AFTER_DAYS &&
      !row.hasComment
    ) {
      plan.stale.push(row.key);
    }
  }
  return plan;
}
