import * as os from "node:os";
import { Decimal128, MongoClient } from "mongodb";
import { createConnection, Connection } from "mongoose";
import { MongoDatabase } from "../src/database/database.module";
import {
  Asset,
  LedgerAccount,
  PhaseOneLedgerEntryDocument,
  UserDocument,
} from "../src/database/documents";
import { ledgerEntrySchema } from "../src/database/schemas";
import {
  LedgerService,
  CanonicalLedgerTransactionInput,
} from "../src/ledger/ledger.service";
import { requireTestMongoUri } from "./test-mongodb";

const testUri = requireTestMongoUri();

const userId = "41111111-1111-4111-8111-111111111111";
const otherUserId = "42222222-2222-4222-8222-222222222222";
const userIds = [userId, otherUserId];

describe("canonical ledger foundation (MongoDB replica set)", () => {
  let database: MongoDatabase;
  let ledger: LedgerService;
  let appendOnlyConnection: Connection;
  let originalMongoUri: string | undefined;
  let originalDatabaseName: string | undefined;

  beforeAll(async () => {
    originalMongoUri = process.env.MONGODB_URI;
    originalDatabaseName = process.env.MONGODB_DATABASE;
    process.env.MONGODB_URI = testUri;
    delete process.env.MONGODB_DATABASE;
    database = new MongoDatabase();
    await database.onModuleInit();
    ledger = new LedgerService(database);
    appendOnlyConnection = await createConnection(testUri, {
      appName: "bezix-ledger-append-only-test",
      runtimeAdapters: { os },
      serverSelectionTimeoutMS: 10_000,
    }).asPromise();
    appendOnlyConnection.model(
      "LedgerAppendOnlyProbe",
      ledgerEntrySchema,
      "ledger_entries",
    );
  });

  beforeEach(async () => {
    await database
      .collection<UserDocument>("users")
      .deleteMany({ _id: { $in: userIds } });
    await database
      .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
      .deleteMany({ userId: { $in: userIds } });
    const now = new Date();
    await database.collection<UserDocument>("users").insertMany(
      userIds.map((id) => ({
        _id: id,
        name: "Ledger Integration User",
        createdAt: now,
        updatedAt: now,
      })),
    );
  });

  afterAll(async () => {
    if (database) {
      await database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .deleteMany({ userId: { $in: userIds } });
      await database
        .collection<UserDocument>("users")
        .deleteMany({ _id: { $in: userIds } });
      await database.onModuleDestroy();
    }
    await appendOnlyConnection?.close();
    if (originalMongoUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = originalMongoUri;
    if (originalDatabaseName === undefined) delete process.env.MONGODB_DATABASE;
    else process.env.MONGODB_DATABASE = originalDatabaseName;
  });

  function transaction(
    entries: CanonicalLedgerTransactionInput["entries"],
    referenceId = "ledger-test-reference",
  ) {
    return database.transaction((session) =>
      ledger.recordTransaction(session, {
        entries,
        referenceType: "LEDGER_TEST",
        referenceId,
        description: "Ledger integration test",
      }),
    );
  }

  function entry(
    asset: Asset,
    account: LedgerAccount,
    entryType: "DEBIT" | "CREDIT",
    amount: string,
    entryUserId = userId,
  ) {
    return { userId: entryUserId, asset, account, entryType, amount };
  }

  it("creates CREDIT and DEBIT entries for available and reserved accounts", async () => {
    const transactionId = await transaction([
      entry("IRR", "SYSTEM_CLEARING", "DEBIT", "100.25"),
      entry("IRR", "USER_WALLET_AVAILABLE", "CREDIT", "80.25"),
      entry("IRR", "USER_WALLET_RESERVED", "CREDIT", "20"),
    ]);
    const rows = await database
      .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
      .find({ transactionId })
      .sort({ account: 1 })
      .toArray();

    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((row) => row.transactionId))).toEqual(
      new Set([transactionId]),
    );
    expect(rows.map((row) => row.entryType).sort()).toEqual([
      "CREDIT",
      "CREDIT",
      "DEBIT",
    ]);
    expect(
      rows
        .find((row) => row.account === "USER_WALLET_AVAILABLE")
        ?.amount.toString(),
    ).toBe("80.25");
    expect(
      rows
        .find((row) => row.account === "USER_WALLET_RESERVED")
        ?.amount.toString(),
    ).toBe("20");
  });

  it("persists Decimal128 amounts without losing precision", async () => {
    const exact = "1.23456789012345678901234567890123";
    const transactionId = await transaction([
      entry("GOLD", "SYSTEM_CLEARING", "DEBIT", exact),
      entry("GOLD", "USER_WALLET_AVAILABLE", "CREDIT", exact),
    ]);
    const row = await database
      .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
      .findOne({ transactionId, account: "USER_WALLET_AVAILABLE" });

    expect(row?.amount).toBeInstanceOf(Decimal128);
    expect(row?.amount.toString()).toBe(exact);
  });

  it.each([
    "0",
    "0.000",
    "-1",
    "1e-8",
    "1.12345678901234567890123456789012345",
  ])("rejects invalid or non-positive amount %s", async (amount) => {
    await expect(
      transaction([
        entry("IRR", "SYSTEM_CLEARING", "DEBIT", amount),
        entry("IRR", "USER_WALLET_AVAILABLE", "CREDIT", "1"),
      ]),
    ).rejects.toMatchObject({ response: { code: "INVALID_LEDGER_AMOUNT" } });
  });

  it("rejects unsupported assets, accounts, directions, and unknown users", async () => {
    await expect(
      transaction([
        {
          ...entry("IRR", "SYSTEM_CLEARING", "DEBIT", "1"),
          asset: "USDT" as Asset,
        },
        entry("IRR", "USER_WALLET_AVAILABLE", "CREDIT", "1"),
      ]),
    ).rejects.toMatchObject({ response: { code: "INVALID_LEDGER_ASSET" } });
    await expect(
      transaction([
        {
          ...entry("IRR", "SYSTEM_CLEARING", "DEBIT", "1"),
          account: "BANK" as LedgerAccount,
        },
        entry("IRR", "USER_WALLET_AVAILABLE", "CREDIT", "1"),
      ]),
    ).rejects.toMatchObject({ response: { code: "INVALID_LEDGER_ACCOUNT" } });
    await expect(
      transaction([
        {
          ...entry("IRR", "SYSTEM_CLEARING", "DEBIT", "1"),
          entryType: "SIDEWAYS" as "DEBIT",
        },
        entry("IRR", "USER_WALLET_AVAILABLE", "CREDIT", "1"),
      ]),
    ).rejects.toMatchObject({ response: { code: "INVALID_LEDGER_DIRECTION" } });
    await expect(
      transaction([
        entry(
          "IRR",
          "SYSTEM_CLEARING",
          "DEBIT",
          "1",
          "43333333-3333-4333-8333-333333333333",
        ),
        entry("IRR", "USER_WALLET_AVAILABLE", "CREDIT", "1"),
      ]),
    ).rejects.toMatchObject({ response: { code: "LEDGER_USER_NOT_FOUND" } });
  });

  it("rejects an empty business reference", async () => {
    await expect(
      database.transaction((session) =>
        ledger.recordTransaction(session, {
          entries: [
            entry("IRR", "SYSTEM_CLEARING", "DEBIT", "1"),
            entry("IRR", "USER_WALLET_AVAILABLE", "CREDIT", "1"),
          ],
          referenceType: " ",
          referenceId: "reference",
          description: "Invalid reference test",
        }),
      ),
    ).rejects.toMatchObject({ response: { code: "INVALID_LEDGER_REFERENCE" } });
  });

  it("rejects unbalanced entries and prevents one asset from balancing another", async () => {
    await expect(
      transaction([
        entry("IRR", "SYSTEM_CLEARING", "DEBIT", "10"),
        entry("IRR", "USER_WALLET_AVAILABLE", "CREDIT", "9"),
      ]),
    ).rejects.toMatchObject({
      response: { code: "UNBALANCED_LEDGER_TRANSACTION" },
    });
    await expect(
      transaction([
        entry("IRR", "SYSTEM_CLEARING", "DEBIT", "10"),
        entry("GOLD", "USER_WALLET_AVAILABLE", "CREDIT", "10"),
      ]),
    ).rejects.toMatchObject({
      response: { code: "UNBALANCED_LEDGER_TRANSACTION" },
    });
  });

  it("requires a MongoDB transaction session", async () => {
    const session = (
      appendOnlyConnection.getClient() as unknown as MongoClient
    ).startSession();
    try {
      await expect(
        ledger.recordTransaction(session, {
          entries: [
            entry("IRR", "SYSTEM_CLEARING", "DEBIT", "1"),
            entry("IRR", "USER_WALLET_AVAILABLE", "CREDIT", "1"),
          ],
          referenceType: "LEDGER_TEST",
          referenceId: "outside-session",
          description: "Must not write outside a transaction",
        }),
      ).rejects.toMatchObject({
        response: { code: "LEDGER_TRANSACTION_REQUIRED" },
      });
    } finally {
      await session.endSession();
    }
  });

  it("prevents duplicate business entries with the database unique index", async () => {
    const entries = [
      entry("IRR", "SYSTEM_CLEARING", "DEBIT", "5"),
      entry("IRR", "USER_WALLET_AVAILABLE", "CREDIT", "5"),
    ];
    await transaction(entries, "duplicate-reference");
    await expect(
      transaction(entries, "duplicate-reference"),
    ).rejects.toMatchObject({
      response: { code: "DUPLICATE_LEDGER_ENTRY" },
    });
    expect(
      await database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .countDocuments({ referenceId: "duplicate-reference" }),
    ).toBe(2);
  });

  it("rolls back ledger inserts when the caller transaction fails", async () => {
    await expect(
      database.transaction(async (session) => {
        await ledger.recordTransaction(session, {
          entries: [
            entry("IRR", "SYSTEM_CLEARING", "DEBIT", "7"),
            entry("IRR", "USER_WALLET_AVAILABLE", "CREDIT", "7"),
          ],
          referenceType: "LEDGER_TEST",
          referenceId: "rollback-reference",
          description: "Will be rolled back",
        });
        throw new Error("fail after ledger insert");
      }),
    ).rejects.toThrow("fail after ledger insert");
    expect(
      await database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .countDocuments({ referenceId: "rollback-reference" }),
    ).toBe(0);
  });

  it("allows only one concurrent insert for a duplicate business reference", async () => {
    const entries = [
      entry("IRR", "SYSTEM_CLEARING", "DEBIT", "11"),
      entry("IRR", "USER_WALLET_AVAILABLE", "CREDIT", "11"),
    ];
    const results = await Promise.allSettled([
      transaction(entries, "concurrent-reference"),
      transaction(entries, "concurrent-reference"),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    expect(
      await database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .countDocuments({ referenceId: "concurrent-reference" }),
    ).toBe(2);
  });

  it("rejects Mongoose update and delete attempts for append-only entries", async () => {
    const transactionId = await transaction(
      [
        entry("IRR", "SYSTEM_CLEARING", "DEBIT", "3"),
        entry("IRR", "USER_WALLET_AVAILABLE", "CREDIT", "3"),
      ],
      "append-only-reference",
    );
    const row = await database
      .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
      .findOne({ transactionId, account: "USER_WALLET_AVAILABLE" });
    if (!row) throw new Error("Ledger test entry was not persisted");
    const model = appendOnlyConnection.model("LedgerAppendOnlyProbe");

    await expect(
      model
        .updateOne({ _id: row._id }, { $set: { description: "changed" } })
        .exec(),
    ).rejects.toThrow("Ledger entries are append-only");
    await expect(model.deleteOne({ _id: row._id }).exec()).rejects.toThrow(
      "Ledger entries are append-only",
    );
    const persisted = await database
      .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
      .findOne({ _id: row._id });
    expect(persisted?.description).toBe("Ledger integration test");
  });
});
