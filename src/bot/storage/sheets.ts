import assert from "node:assert";
import { createLogger } from "../../utils/logger.js";
import {
  GoogleSpreadsheet,
  GoogleSpreadsheetWorksheet,
} from "google-spreadsheet";
import { JWT } from "google-auth-library";
import type {
  TransactionRow,
  TransactionStorage,
  AccountBalance,
} from "../../types.js";
import { TransactionStatuses } from "israeli-bank-scrapers/lib/transactions.js";
import { CompanyTypes } from "israeli-bank-scrapers";
import { sendError } from "../notifier.js";
import { sendDeprecationMessage } from "../deprecationManager.js";
import { createSaveStats } from "../saveStats.js";
import { tableRow } from "../transactionTableRow.js";
import type { MoneymanConfig } from "../../config.js";
import {
  amountOf,
  dayOf,
  planPendingSettlement,
  type SheetPendingRow,
} from "./pendingSettle.js";

const logger = createLogger("GoogleSheetsStorage");

const BALANCES_SHEET_NAME = "Balances";
const BALANCES_HEADERS = ["account", "companyId", "balance", "updated at"];

// Bank accounts report a "current balance" that already reflects pending
// transactions (holds/not-yet-settled items), but pending transactions were
// otherwise excluded entirely from the sheet - so any derived/running
// balance calculation was permanently off by the pending amount until it
// settled. Bank standing orders/transfers rarely change amount between
// pending and completed (unlike card charges, where tips/holds commonly
// do), so the risk of a pending row later duplicating as a differently-
// hashed completed row is low here - include pending for these companies.
const PENDING_TRANSACTIONS_ALLOWED_COMPANIES: ReadonlyArray<CompanyTypes> = [
  CompanyTypes.pagi,
];

export class GoogleSheetsStorage implements TransactionStorage {
  private worksheetName: string;

  constructor(private config: MoneymanConfig) {
    this.worksheetName =
      this.config.storage.googleSheets?.worksheetName || "_moneyman";
  }
  canSave() {
    return Boolean(this.config.storage.googleSheets);
  }

  /**
   * Upserts the latest known balance per account into a "Balances" sheet
   * (created automatically on first use). One row per account, overwritten
   * in place each run rather than appended, so it always reflects the
   * current balance rather than growing forever.
   */
  async saveBalances(balances: Array<AccountBalance>) {
    const doc = await this.getDoc();

    let sheet = doc.sheetsByTitle[BALANCES_SHEET_NAME];
    if (!sheet) {
      sheet = await doc.addSheet({
        title: BALANCES_SHEET_NAME,
        headerValues: BALANCES_HEADERS,
      });
    } else {
      await sheet.loadHeaderRow();
    }

    const rows = await sheet.getRows();
    const updatedAt = new Date().toISOString();

    for (const balance of balances) {
      const existing = rows.find(
        (row) =>
          row.get("account") === balance.account &&
          row.get("companyId") === balance.companyId,
      );

      if (existing) {
        existing.set("balance", balance.balance);
        existing.set("updated at", updatedAt);
        await existing.save();
      } else {
        await sheet.addRow({
          account: balance.account,
          companyId: balance.companyId,
          balance: balance.balance,
          "updated at": updatedAt,
        });
      }
    }
  }

  async saveTransactions(
    txns: Array<TransactionRow>,
    onProgress: (status: string) => Promise<void>,
  ) {
    const [doc] = await Promise.all([this.getDoc(), onProgress("Getting doc")]);

    await onProgress(`Getting sheet ${this.worksheetName}`);
    const sheet = doc.sheetsByTitle[this.worksheetName];
    assert(sheet, `Sheet ${this.worksheetName} not found`);

    const [headerRowResult] = await Promise.allSettled([
      sheet.loadHeaderRow(),
      onProgress(`Loading header row`),
    ]);

    if (headerRowResult.status === "rejected") {
      logger("Error loading header row", headerRowResult.reason);
      sendError(headerRowResult.reason, "GoogleSheetsStorage::loadHeaderRow");
      await onProgress(`Loading header row failed: ${headerRowResult.reason}`);
      throw new Error(`Failed to load header row: ${headerRowResult.reason}`);
    }
    logger(`Loaded header row: ${sheet.headerValues}`);

    const existingHashes = await this.loadHashes(sheet, onProgress);

    const stats = createSaveStats("Google Sheets", this.worksheetName, txns, {
      highlightedTransactions: {
        Added: [] as Array<TransactionRow>,
      },
    });

    const newTxns = txns.filter((tx) => {
      if (this.config.options.scraping.transactionHashType === "moneyman") {
        // Use the new uniqueId as the unique identifier for the transactions if the hash type is moneyman
        if (existingHashes.has(tx.uniqueId)) {
          stats.existing++;
          return false;
        }
      }

      if (existingHashes.has(tx.hash)) {
        if (this.config.options.scraping.transactionHashType === "moneyman") {
          logger(`Skipping, old hash ${tx.hash} is already in the sheet`);
        }

        // To avoid double counting, skip if the new hash is already in the sheet
        if (!existingHashes.has(tx.uniqueId)) {
          stats.existing++;
        }

        return false;
      }

      return (
        tx.status !== TransactionStatuses.Pending ||
        PENDING_TRANSACTIONS_ALLOWED_COMPANIES.includes(tx.companyId)
      );
    });

    const hasRawColumn = sheet.headerValues.includes("raw");

    // A pending bank row is replaced in place by its completed version rather
    // than kept next to it as a double; pending rows the bank dropped go away.
    const settled = await this.settlePending(
      sheet,
      txns,
      existingHashes,
      hasRawColumn,
      onProgress,
    );
    if (settled.size) {
      stats.existing += settled.size;
      for (let i = newTxns.length - 1; i >= 0; i--) {
        if (settled.has(newTxns[i])) newTxns.splice(i, 1);
      }
    }

    const rows = newTxns.map((tx) => tableRow(tx, hasRawColumn));
    if (rows.length) {
      stats.highlightedTransactions.Added.push(...newTxns);
      stats.added = rows.length;
      const [addRowsResult] = await Promise.allSettled([
        sheet.addRows(rows),
        onProgress(`Saving ${rows.length} rows`),
      ]);
      if (this.config.options.scraping.transactionHashType !== "moneyman") {
        sendDeprecationMessage("hashFiledChange");
      }

      if (addRowsResult.status === "rejected") {
        logger("Error saving rows", addRowsResult.reason);
        sendError(
          addRowsResult.reason,
          "GoogleSheetsStorage::saveTransactions",
        );
        await onProgress(
          `recovering stats after saving failed: ${addRowsResult.reason}`,
        );

        try {
          const hashes = await this.loadHashes(sheet, onProgress);
          const notSaved = newTxns.filter(
            ({ hash, uniqueId }) => !hashes.has(hash) && !hashes.has(uniqueId),
          );
          stats.added -= notSaved.length;
          stats.otherSkipped = notSaved.length;
        } catch (e) {
          logger("Error loading hashes", e);
          sendError(e, "GoogleSheetsStorage::saveTransactions");
        }
      }
    }

    return stats;
  }

  /**
   * Settles pending rows of banks in PENDING_TRANSACTIONS_ALLOWED_COMPANIES:
   * each one whose completed version arrived is overwritten with it (keeping
   * the row's comment), and each one the bank no longer reports is deleted.
   * Returns the transactions used, so they are not added again. Any error is
   * reported and ignored: the run then saves as it did before this existed.
   */
  private async settlePending(
    sheet: GoogleSpreadsheetWorksheet,
    txns: Array<TransactionRow>,
    existingHashes: Set<string>,
    hasRawColumn: boolean,
    onProgress: (status: string) => Promise<void>,
  ): Promise<Set<TransactionRow>> {
    const used = new Set<TransactionRow>();
    const incoming = txns.filter((tx) =>
      PENDING_TRANSACTIONS_ALLOWED_COMPANIES.includes(tx.companyId),
    );
    if (!incoming.length || !sheet.headerValues.includes("status")) return used;

    try {
      await onProgress("Matching pending bank rows");
      const rows = await sheet.getRows();
      const raw = (row: (typeof rows)[number]) => {
        try {
          return JSON.parse(String(row.get("raw") || "{}"));
        } catch {
          return {};
        }
      };
      const pending: Array<SheetPendingRow<(typeof rows)[number]>> = [];
      for (const row of rows) {
        if (String(row.get("status") || "") !== TransactionStatuses.Pending)
          continue;
        const r = raw(row);
        const companyId = String(row.get("companyId") || r.companyId || "");
        if (
          !PENDING_TRANSACTIONS_ALLOWED_COMPANIES.includes(
            companyId as CompanyTypes,
          )
        )
          continue;
        pending.push({
          key: row,
          account: String(row.get("account") || r.account || ""),
          companyId,
          amount: amountOf(r.chargedAmount ?? row.get("amount")),
          day: dayOf(r.date || row.get("date")),
          hash: String(row.get("hash") || ""),
          hasComment: String(row.get("comment") || "").trim() !== "",
        });
      }
      if (!pending.length) return used;

      const plan = planPendingSettlement(
        pending,
        incoming,
        existingHashes,
        dayOf(new Date().toISOString()),
      );

      for (const { key: row, tx } of plan.settle) {
        const values = tableRow(tx, hasRawColumn) as Record<string, unknown>;
        for (const header of sheet.headerValues) {
          if (header === "comment" || !(header in values)) continue;
          row.set(header, values[header]);
        }
        await row.save();
        used.add(tx);
        logger(`Settled pending row ${row.rowNumber} with ${tx.hash}`);
      }

      // Bottom up, so deleting a row doesn't move the ones still to delete
      const stale = [...plan.stale].sort((a, b) => b.rowNumber - a.rowNumber);
      for (const row of stale) {
        logger(`Removing pending row ${row.rowNumber}: no longer at the bank`);
        await row.delete();
      }

      if (plan.settle.length || stale.length) {
        await onProgress(
          `Pending rows: ${plan.settle.length} settled, ${stale.length} removed`,
        );
      }
    } catch (e) {
      logger("Settling pending rows failed", e);
      sendError(e, "GoogleSheetsStorage::settlePending");
    }
    return used;
  }

  private async getDoc() {
    const googleSheetsConfig = this.config.storage.googleSheets;
    assert(googleSheetsConfig, "Google Sheets configuration not found");

    const authClient = new JWT({
      email: googleSheetsConfig.serviceAccountEmail,
      key: googleSheetsConfig.serviceAccountPrivateKey,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });
    const doc = new GoogleSpreadsheet(googleSheetsConfig.sheetId, authClient);
    await doc.loadInfo();
    return doc;
  }

  /**
   * Load hashes from the "hash" column, assuming the first row is a header row
   */
  private async loadHashes(
    sheet: GoogleSpreadsheetWorksheet,
    onProgress: (status: string) => Promise<void>,
  ) {
    const column = sheet.headerValues.indexOf("hash");
    assert(column !== -1, "Hash column not found");
    assert(column < 26, "Currently only supports single letter columns");

    const columnLetter = String.fromCharCode(65 + column);
    const range = `${columnLetter}2:${columnLetter}`;

    const [columns] = await Promise.allSettled([
      sheet.getCellsInRange(range, {
        majorDimension: "COLUMNS",
      }) as Promise<string[][]>,
      onProgress(`Loading hashes (${range})`),
    ]);

    if (columns.status === "rejected") {
      logger("Failed to load hashes", columns.reason);
      await onProgress(`Loading hashes failed: ${columns.reason}`);
      throw new Error(`Loading hashes failed: ${columns.reason}`);
    }

    return Array.isArray(columns.value)
      ? new Set(columns.value[0])
      : new Set<string>();
  }
}
