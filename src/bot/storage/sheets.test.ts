import { GoogleSheetsStorage } from "./sheets.js";
import {
  GoogleSpreadsheet,
  GoogleSpreadsheetWorksheet,
} from "google-spreadsheet";
import { mock, mockClear } from "jest-mock-extended";
import { config, transactionRow } from "../../utils/tests.js";
import type { MoneymanConfig } from "../../config.js";
import { LoggingOptionsSchema } from "../../config.schema.js";

// Create mocks at top level
const mockSheet = mock<GoogleSpreadsheetWorksheet>({
  headerValues: ["date", "amount", "description", "hash"],
});
const mockDoc = mock<GoogleSpreadsheet>({
  sheetsByTitle: { _moneyman: mockSheet },
});

// Mock the google-spreadsheet module
jest.mock("google-spreadsheet", () => ({
  GoogleSpreadsheet: jest.fn(() => mockDoc),
}));
jest.mock("google-auth-library");

// Mock logger
jest.mock("../../utils/logger.js", () => ({
  createLogger: () => jest.fn(),
}));

// Mock other dependencies
jest.mock("../notifier.js", () => ({
  sendError: jest.fn(),
}));

jest.mock("../saveStats.js", () => ({
  createSaveStats: jest.fn().mockReturnValue({
    existing: 0,
    added: 0,
    highlightedTransactions: { Added: [] },
  }),
}));

jest.mock("../transactionTableRow.js", () => ({
  tableRow: jest.fn().mockReturnValue({}),
}));

describe("GoogleSheetsStorage", () => {
  let storage: GoogleSheetsStorage;

  beforeEach(() => {
    const mockConfig: MoneymanConfig = config();
    mockConfig.storage.googleSheets = {
      serviceAccountPrivateKey: "test-key",
      serviceAccountEmail: "test@example.com",
      sheetId: "test-sheet-id",
      worksheetName: "_moneyman",
    };

    storage = new GoogleSheetsStorage(mockConfig);

    // Setup default mock implementations
    mockSheet.getCellsInRange.mockResolvedValue([[]]);
    mockSheet.addRows.mockResolvedValue([]);
    mockSheet.loadHeaderRow.mockResolvedValue(undefined);
    mockDoc.loadInfo.mockResolvedValue(undefined);
  });

  afterEach(() => {
    jest.clearAllMocks();
    mockClear(mockDoc);
    mockClear(mockSheet);
  });

  describe("error handling for Google API operations", () => {
    it("should throw error when doc.loadInfo fails", async () => {
      const errorMessage =
        "Google API error - [503] The service is currently unavailable";
      mockDoc.loadInfo.mockRejectedValue(new Error(errorMessage));

      await expect((storage as any).getDoc()).rejects.toThrow(errorMessage);
      expect(mockDoc.loadInfo).toHaveBeenCalledTimes(1);
    });

    it("should throw error when sheet.addRows fails", async () => {
      mockDoc.loadInfo.mockResolvedValue(undefined);
      mockSheet.loadHeaderRow.mockResolvedValue(undefined);

      const errorMessage =
        "Google API error - [503] The service is currently unavailable";
      mockSheet.addRows.mockRejectedValue(new Error(errorMessage));

      const mockTxn = transactionRow({
        account: "test-account",
        hash: "test-hash",
        uniqueId: "test-unique-id",
      });

      // The function should not throw but handle error internally
      const result = await storage.saveTransactions([mockTxn], async () => {});

      expect(mockSheet.addRows).toHaveBeenCalledTimes(1);
      // Check that getCellsInRange was called again to reload hashes after error
      expect(mockSheet.getCellsInRange).toHaveBeenCalledTimes(2);
      expect(result.otherSkipped).toBe(1);
      expect(result.added).toBe(0);
    });

    it("should throw error when sheet.loadHeaderRow fails", async () => {
      mockDoc.loadInfo.mockResolvedValue(undefined);

      const errorMessage =
        "Google API error - [503] The service is currently unavailable";
      mockSheet.loadHeaderRow.mockRejectedValue(new Error(errorMessage));

      const mockTxn = transactionRow({
        account: "test-account",
        hash: "test-hash",
        uniqueId: "test-unique-id",
      });

      await expect(
        storage.saveTransactions([mockTxn], async () => {}),
      ).rejects.toThrow(errorMessage);

      expect(mockSheet.loadHeaderRow).toHaveBeenCalledTimes(1);
    });

    it("should throw error when sheet.getCellsInRange fails", async () => {
      mockDoc.loadInfo.mockResolvedValue(undefined);
      mockSheet.loadHeaderRow.mockResolvedValue(undefined);

      const errorMessage =
        "Google API error - [503] The service is currently unavailable";
      mockSheet.getCellsInRange.mockRejectedValue(new Error(errorMessage));

      const mockTxn = transactionRow({
        account: "test-account",
        hash: "test-hash",
        uniqueId: "test-unique-id",
      });

      await expect(
        storage.saveTransactions([mockTxn], async () => {}),
      ).rejects.toThrow(errorMessage);

      expect(mockSheet.getCellsInRange).toHaveBeenCalledTimes(1);
    });

    it("should handle any error type without retrying", async () => {
      const errorTypes = [
        "Network error",
        "Authentication failed",
        "Invalid request",
        "503 Service Unavailable",
      ];

      for (const errorMessage of errorTypes) {
        mockDoc.loadInfo.mockRejectedValue(new Error(errorMessage));

        await expect((storage as any).getDoc()).rejects.toThrow(errorMessage);
        expect(mockDoc.loadInfo).toHaveBeenCalledTimes(1);

        mockDoc.loadInfo.mockClear();
      }
    });
  });

  describe("pending bank rows", () => {
    const headers = [
      "date",
      "amount",
      "description",
      "hash",
      "comment",
      "account",
      "companyId",
      "status",
    ];
    const fakeRow = (values: Record<string, string>, rowNumber: number) => {
      const data: Record<string, unknown> = { ...values };
      return {
        rowNumber,
        get: jest.fn((k: string) => data[k]),
        set: jest.fn((k: string, v: unknown) => {
          data[k] = v;
        }),
        save: jest.fn().mockResolvedValue(undefined),
        delete: jest.fn().mockResolvedValue(undefined),
      };
    };

    beforeEach(() => {
      (mockSheet as any).headerValues = headers;
    });
    afterEach(() => {
      (mockSheet as any).headerValues = [
        "date",
        "amount",
        "description",
        "hash",
      ];
    });

    it("overwrites a pending row with its completed version instead of adding a second row", async () => {
      const pendingHash =
        "2026-12-07T22:00:00.000Z_-551.63_העברה מיידית__pagi_511323";
      const pending = fakeRow(
        {
          date: "2026-12-08",
          amount: "-551.63",
          description: "העברה מיידית",
          hash: pendingHash,
          account: "511323",
          companyId: "pagi",
          status: "pending",
          comment: "",
        },
        10,
      );
      mockSheet.getRows.mockResolvedValue([pending] as any);
      mockSheet.getCellsInRange.mockResolvedValue([[pendingHash]]);

      const completed = transactionRow({
        date: "2026-12-08T22:00:00.000Z",
        chargedAmount: -551.63,
        description: "העברה מהחשבון",
        status: "completed" as any,
        account: "511323",
        companyId: "pagi" as any,
        hash: "2026-12-08T22:00:00.000Z_-551.63_העברה מהחשבון__pagi_511323",
        uniqueId: "u-completed",
      });
      const unrelated = transactionRow({
        date: "2026-12-08T22:00:00.000Z",
        chargedAmount: 144,
        account: "511323",
        companyId: "pagi" as any,
        hash: "h-unrelated",
        uniqueId: "u-unrelated",
      });

      await storage.saveTransactions([completed, unrelated], async () => {});

      expect(pending.save).toHaveBeenCalledTimes(1);
      expect(pending.delete).not.toHaveBeenCalled();
      // only the unrelated transaction is appended
      expect(mockSheet.addRows).toHaveBeenCalledTimes(1);
      expect(mockSheet.addRows.mock.calls[0][0]).toHaveLength(1);
    });

    it("saves as before when reading the rows fails", async () => {
      mockSheet.getRows.mockRejectedValue(new Error("boom"));
      const t = transactionRow({
        companyId: "pagi" as any,
        hash: "h1",
        uniqueId: "u1",
      });
      await storage.saveTransactions([t], async () => {});
      expect(mockSheet.addRows.mock.calls[0][0]).toHaveLength(1);
    });
  });

  describe("canSave", () => {
    it("should return false when GOOGLE_SHEET_ID is missing", () => {
      const configWithoutGoogleSheets: MoneymanConfig = {
        accounts: [],
        storage: {},
        options: {
          scraping: {
            daysBack: 10,
            futureMonths: 1,
            transactionHashType: "",
            additionalTransactionInfo: false,
            includeRawTransaction: false,
            hiddenDeprecations: [],
            maxParallelScrapers: 1,
            domainTracking: false,
          },
          security: {
            blockByDefault: false,
          },
          notifications: {},
          logging: LoggingOptionsSchema.parse({}),
        },
      };

      const newStorage = new GoogleSheetsStorage(configWithoutGoogleSheets);
      expect(newStorage.canSave()).toBe(false);
    });
  });
});
