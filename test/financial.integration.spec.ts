import { Decimal128 } from "mongodb";
import {
  addDecimals,
  decimalToString,
  parseExactDecimal,
} from "../src/common/exact-decimal";
import { MongoDatabase } from "../src/database/database.module";
import { Entry, LedgerService } from "../src/ledger/ledger.service";
import {
  Asset,
  Currency,
  LedgerEntryDocument,
  PhaseOneLedgerEntryDocument,
  PhaseOneWalletDocument,
  IdempotencyDocument,
  WalletDocument,
} from "../src/database/documents";
import { ReconciliationService } from "../src/reconciliation/reconciliation.service";
import { ReconciliationQueryInput } from "../src/reconciliation/dto/input/reconciliation-query.input";
import { WalletService } from "../src/wallet/wallet.service";
import { IdempotencyService } from "../src/idempotency/idempotency.service";
import { requireTestMongoUri } from "./test-mongodb";

const testUri = requireTestMongoUri();

describe("wallet reconciliation (MongoDB replica set integration)", () => {
  let database: MongoDatabase;
  let service: ReconciliationService;
  let ledger: LedgerService;
  let wallets: WalletService;
  let idempotency: IdempotencyService;
  let originalMongoUri: string | undefined;
  let originalDatabaseName: string | undefined;
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";

  beforeAll(async () => {
    originalMongoUri = process.env.MONGODB_URI;
    originalDatabaseName = process.env.MONGODB_DATABASE;
    process.env.MONGODB_URI = testUri;
    delete process.env.MONGODB_DATABASE;
    database = new MongoDatabase();
    await database.onModuleInit();
    ledger = new LedgerService(database);
    service = new ReconciliationService(database);
    idempotency = new IdempotencyService(database);
    wallets = new WalletService(database, ledger, idempotency);
  });

  beforeEach(async () => {
    for (const name of ["wallets", "ledger_entries", "idempotency_keys"])
      await database.collection(name).deleteMany({});
  });

  afterEach(async () => {
    const fixtureUsers = [userA, userB];
    await database.collection("wallets").deleteMany({
      $or: [
        { user_id: { $in: fixtureUsers } },
        { userId: { $in: fixtureUsers } },
      ],
    });
    await database.collection("ledger_entries").deleteMany({
      $or: [
        { related_user_id: { $in: fixtureUsers } },
        { userId: { $in: fixtureUsers } },
      ],
    });
    await database
      .collection("idempotency_keys")
      .deleteMany({ userId: { $in: fixtureUsers } });
  });

  afterAll(async () => {
    const fixtureUsers = [userA, userB];
    await database
      ?.collection("wallets")
      .deleteMany({
        $or: [
          { user_id: { $in: fixtureUsers } },
          { userId: { $in: fixtureUsers } },
        ],
      });
    await database
      ?.collection("ledger_entries")
      .deleteMany({
        $or: [
          { related_user_id: { $in: fixtureUsers } },
          { userId: { $in: fixtureUsers } },
        ],
      });
    await database
      ?.collection("idempotency_keys")
      .deleteMany({ userId: { $in: fixtureUsers } });
    await database?.onModuleDestroy();
    if (originalMongoUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = originalMongoUri;
    if (originalDatabaseName === undefined) delete process.env.MONGODB_DATABASE;
    else process.env.MONGODB_DATABASE = originalDatabaseName;
  });

  async function seedWallet(
    userId: string,
    available: string,
    reserved: string,
    asset: Currency = "IRR",
  ) {
    await database.collection<WalletDocument>("wallets").insertOne({
      _id: `${userId}-${asset}`,
      user_id: userId,
      currency: asset,
      available_balance: Decimal128.fromString(available),
      reserved_balance: Decimal128.fromString(reserved),
      created_at: new Date("2026-01-01T00:00:00Z"),
      updated_at: new Date("2026-01-01T00:00:00Z"),
    });
  }

  async function recordWalletBalances(
    userId: string,
    available: string,
    reserved: string,
    asset: Currency = "IRR",
  ) {
    const entries: Entry[] = [
      {
        account: "USER_WALLET_AVAILABLE",
        userId,
        amount: available,
        currency: asset,
        side: "CREDIT",
      },
      {
        account: "USER_WALLET_RESERVED",
        userId,
        amount: reserved,
        currency: asset,
        side: "CREDIT",
      },
      {
        account: "ADJUSTMENT_CLEARING",
        amount: available,
        currency: asset,
        side: "DEBIT",
      },
      {
        account: "ADJUSTMENT_CLEARING",
        amount: reserved,
        currency: asset,
        side: "DEBIT",
      },
    ];
    await database.transaction((session) =>
      ledger.record(session, {
        entries: entries.filter((entry) => entry.amount !== "0"),
        referenceType: "TEST_SEED",
        referenceId: `${userId}-${asset}`,
        userId,
        description: "Integration seed",
      }),
    );
  }

  async function seedCanonicalWallet(
    userId: string,
    asset: Asset,
    available: string,
    reserved: string,
  ) {
    const now = new Date("2026-01-01T00:00:00Z");
    await database.collection<PhaseOneWalletDocument>("wallets").insertOne({
      _id: `${userId}-${asset}`,
      userId,
      asset,
      availableBalance: Decimal128.fromString(available),
      reservedBalance: Decimal128.fromString(reserved),
      createdAt: now,
      updatedAt: now,
    });
  }

  async function recordCanonicalOpeningBalance(
    userId: string,
    asset: Asset,
    available: string,
    reserved: string,
  ) {
    const transactionId = `${userId}-${asset}-opening`;
    const referenceId = `${userId}:${asset}`;
    const createdAt = new Date("2026-01-01T00:00:00Z");
    const lines: Array<{
      account:
        "SYSTEM_CLEARING" | "USER_WALLET_AVAILABLE" | "USER_WALLET_RESERVED";
      entryType: "DEBIT" | "CREDIT";
      amount: string;
    }> = [];
    const total = decimalToString(
      addDecimals(parseExactDecimal(available), parseExactDecimal(reserved)),
    );
    if (Decimal128.fromString(total).toString() !== "0") {
      lines.push({
        account: "SYSTEM_CLEARING",
        entryType: "DEBIT",
        amount: total,
      });
    }
    if (Decimal128.fromString(available).toString() !== "0") {
      lines.push(
        {
          account: "USER_WALLET_AVAILABLE",
          entryType: "CREDIT",
          amount: available,
        },
      );
    }
    if (Decimal128.fromString(reserved).toString() !== "0") {
      lines.push(
        {
          account: "USER_WALLET_RESERVED",
          entryType: "CREDIT",
          amount: reserved,
        },
      );
    }
    if (lines.length === 0) return;
    await database
      .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
      .insertMany(
        lines.map((line, index) => ({
          _id: `${transactionId}-${index}`,
          transactionId,
          userId,
          asset,
          account: line.account,
          entryType: line.entryType,
          amount: Decimal128.fromString(line.amount),
          referenceType: "OPENING_BALANCE",
          referenceId,
          description: "Canonical opening balance fixture",
          createdAt,
        })),
      );
  }

  it("returns no discrepancies for balances that match the ledger", async () => {
    await seedWallet(userA, "125000.250001", "1000");
    await recordWalletBalances(userA, "125000.250001", "1000");
    expect(await service.scan(new ReconciliationQueryInput())).toEqual({
      discrepancies: [],
      nextCursor: null,
    });
  });

  it("reports exact discrepancies for each available and reserved bucket", async () => {
    await seedWallet(userA, "125000", "9000");
    await recordWalletBalances(userA, "120000", "10000");
    const result = await service.scan(new ReconciliationQueryInput());
    expect(result.discrepancies).toEqual([
      {
        userId: userA,
        asset: "IRR",
        balanceType: "available",
        recordedBalance: "125000",
        calculatedBalance: "120000",
        difference: "5000",
      },
      {
        userId: userA,
        asset: "IRR",
        balanceType: "reserved",
        recordedBalance: "9000",
        calculatedBalance: "10000",
        difference: "-1000",
      },
    ]);
  });

  it("does not report a missing opening when ledger credits explain the available balance", async () => {
    await seedCanonicalWallet(userA, "GOLD", "0.01", "0");
    const transactionId = `${userA}-GOLD-buy-settlement`;
    const amount = Decimal128.fromString("0.01");
    const createdAt = new Date("2026-01-01T00:00:00Z");
    await database
      .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
      .insertMany([
        {
          _id: `${transactionId}-provider`,
          transactionId,
          userId: userA,
          asset: "GOLD",
          account: "EXTERNAL_PROVIDER",
          entryType: "DEBIT",
          amount,
          referenceType: "ORDER_SETTLEMENT",
          referenceId: transactionId,
          description: "Confirmed GOLD buy",
          createdAt,
        },
        {
          _id: `${transactionId}-wallet`,
          transactionId,
          userId: userA,
          asset: "GOLD",
          account: "USER_WALLET_AVAILABLE",
          entryType: "CREDIT",
          amount,
          referenceType: "ORDER_SETTLEMENT",
          referenceId: transactionId,
          description: "Confirmed GOLD buy",
          createdAt,
        },
      ]);

    await expect(service.scan(new ReconciliationQueryInput())).resolves.toEqual(
      { discrepancies: [], nextCursor: null },
    );
  });

  it("includes a ledger-only user and is strictly read-only", async () => {
    await seedWallet(userA, "0", "0");
    await recordWalletBalances(userB, "600", "0");
    const walletsBefore = await database.collection("wallets").countDocuments();
    const entriesBefore = await database
      .collection("ledger_entries")
      .countDocuments();
    const result = await service.scan(new ReconciliationQueryInput());
    expect(result.discrepancies).toEqual([
      {
        userId: userB,
        asset: "IRR",
        balanceType: "available",
        recordedBalance: "0",
        calculatedBalance: "600",
        difference: "-600",
      },
    ]);
    expect(await database.collection("wallets").countDocuments()).toBe(
      walletsBefore,
    );
    expect(await database.collection("ledger_entries").countDocuments()).toBe(
      entriesBefore,
    );
  });

  it("paginates without skipping keys and includes both currencies", async () => {
    await seedWallet(userA, "1", "0");
    await seedWallet(userA, "2", "0", "USDT");
    await seedWallet(userB, "3", "0");
    const first = await service.scan(
      Object.assign(new ReconciliationQueryInput(), { limit: 1 }),
    );
    expect(first.nextCursor).toBe(`${userA}|IRR`);
    const second = await service.scan(
      Object.assign(new ReconciliationQueryInput(), {
        limit: 1,
        cursor: first.nextCursor!,
      }),
    );
    expect(second.nextCursor).toBe(`${userA}|USDT`);
    const third = await service.scan(
      Object.assign(new ReconciliationQueryInput(), {
        limit: 1,
        cursor: second.nextCursor!,
      }),
    );
    expect(third.discrepancies[0].userId).toBe(userB);
    expect(third.nextCursor).toBeNull();
  });

  it("rolls back all documents written in a failed transaction", async () => {
    const initial = await database.collection("wallets").countDocuments();
    await expect(
      database.transaction(async (session) => {
        await database.collection<WalletDocument>("wallets").insertOne(
          {
            _id: "rollback",
            user_id: userA,
            currency: "IRR",
            available_balance: Decimal128.fromString("1"),
            reserved_balance: Decimal128.fromString("0"),
            created_at: new Date(),
            updated_at: new Date(),
          },
          { session },
        );
        throw new Error("injected failure");
      }),
    ).rejects.toThrow("injected failure");
    expect(await database.collection("wallets").countDocuments()).toBe(initial);
  });

  it("reserves and releases wallet funds with matching ledger entries", async () => {
    await seedWallet(userA, "100000", "0");
    await recordWalletBalances(userA, "100000", "0");

    await wallets.reserve({
      userId: userA,
      currency: "IRR",
      amount: "40000",
      referenceId: "reservation-1",
      description: "Integration reservation",
    });
    await wallets.release({
      userId: userA,
      currency: "IRR",
      amount: "25000",
      referenceId: "release-1",
      description: "Integration release",
    });

    const wallet = await database
      .collection<WalletDocument>("wallets")
      .findOne({ user_id: userA, currency: "IRR" });
    expect(wallet?.available_balance.toString()).toBe("85000");
    expect(wallet?.reserved_balance.toString()).toBe("15000");
    expect(await service.scan(new ReconciliationQueryInput())).toMatchObject({
      discrepancies: [],
    });
  });

  it("replays reservation and release references without duplicate ledger effects", async () => {
    await seedWallet(userA, "100000", "0");
    await recordWalletBalances(userA, "100000", "0");
    const reservation = {
      userId: userA,
      currency: "IRR" as const,
      amount: "80000",
      referenceId: "retry-safe-reservation",
      description: "Idempotent reservation",
    };

    await Promise.all([
      wallets.reserve(reservation),
      wallets.reserve(reservation),
      wallets.reserve(reservation),
    ]);

    await expect(
      database
        .collection<WalletDocument>("wallets")
        .findOne({ user_id: userA, currency: "IRR" }),
    ).resolves.toMatchObject({
      available_balance: Decimal128.fromString("20000"),
      reserved_balance: Decimal128.fromString("80000"),
    });
    expect(
      await database
        .collection<LedgerEntryDocument>("ledger_entries")
        .countDocuments({
          reference_type: "WALLET_RESERVATION",
          reference_id: reservation.referenceId,
        }),
    ).toBe(2);

    const release = {
      userId: userA,
      currency: "IRR" as const,
      amount: "40000",
      referenceId: "retry-safe-release",
      description: "Idempotent release",
    };
    await Promise.all([wallets.release(release), wallets.release(release)]);

    await expect(
      database
        .collection<WalletDocument>("wallets")
        .findOne({ user_id: userA, currency: "IRR" }),
    ).resolves.toMatchObject({
      available_balance: Decimal128.fromString("60000"),
      reserved_balance: Decimal128.fromString("40000"),
    });
    expect(
      await database
        .collection<LedgerEntryDocument>("ledger_entries")
        .countDocuments({
          reference_type: "WALLET_RELEASE",
          reference_id: release.referenceId,
        }),
    ).toBe(2);
    await expect(
      service.scan(new ReconciliationQueryInput()),
    ).resolves.toMatchObject({
      discrepancies: [],
    });
  });

  it("replays a successful adjustment for the same key without double credit", async () => {
    const request = {
      userId: userA,
      currency: "IRR" as const,
      amount: "125",
      reason: "Idempotency test",
    };

    const first = await wallets.adjustment(request, "adjustment-replay");
    const replay = await wallets.adjustment(request, "adjustment-replay");
    const wallet = await database
      .collection<PhaseOneWalletDocument>("wallets")
      .findOne({ userId: userA, asset: "IRR" });

    expect(replay).toEqual(first);
    expect(wallet?.availableBalance.toString()).toBe("125");
    expect(
      await database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .countDocuments({
          userId: userA,
          referenceType: "ADJUSTMENT",
        }),
    ).toBe(2);
    await expect(
      database.collection<IdempotencyDocument>("idempotency_keys").findOne({
        scope: "POST:/internal/adjustments",
        key: "adjustment-replay",
      }),
    ).resolves.toMatchObject({ status: "SUCCEEDED" });
  });

  it("preserves committed adjustment idempotency across database module restart", async () => {
    const request = {
      userId: userA,
      currency: "IRR" as const,
      amount: "875",
      reason: "Committed operation recovery",
    };
    const original = await wallets.adjustment(request, "restart-adjustment");

    await database.onModuleDestroy();
    database = new MongoDatabase();
    await database.onModuleInit();
    ledger = new LedgerService(database);
    service = new ReconciliationService(database);
    idempotency = new IdempotencyService(database);
    wallets = new WalletService(database, ledger, idempotency);
    await database.ping();

    const replay = await wallets.adjustment(request, "restart-adjustment");
    expect(replay).toEqual(original);
    await expect(
      database
        .collection<PhaseOneWalletDocument>("wallets")
        .findOne({ userId: userA, asset: "IRR" }),
    ).resolves.toMatchObject({
      availableBalance: Decimal128.fromString("875"),
    });
    expect(
      await database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .countDocuments({
          userId: userA,
          referenceType: "ADJUSTMENT",
        }),
    ).toBe(2);
    await expect(
      service.scan(new ReconciliationQueryInput()),
    ).resolves.toMatchObject({
      discrepancies: [],
    });
  });

  it("records the authenticated manager as adjustment creator", async () => {
    const result = await wallets.adjustment(
      {
        userId: userA,
        currency: "IRR",
        amount: "75",
        reason: "Manager audit attribution",
      },
      "manager-audit-adjustment",
      userB,
    );

    const entries = await database
      .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
      .find({ referenceType: "ADJUSTMENT", referenceId: result.adjustmentId })
      .toArray();
    expect(entries).toHaveLength(2);
    expect(
      entries.every(
        (entry) =>
          entry.createdByType === "MANAGER" && entry.createdById === userB,
      ),
    ).toBe(true);
  });

  it("rejects a changed payload for an existing adjustment key", async () => {
    await wallets.adjustment(
      {
        userId: userA,
        currency: "IRR",
        amount: "125",
        reason: "Original",
      },
      "adjustment-payload",
    );

    await expect(
      wallets.adjustment(
        {
          userId: userA,
          currency: "IRR",
          amount: "126",
          reason: "Changed",
        },
        "adjustment-payload",
      ),
    ).rejects.toMatchObject({
      response: { code: "IDEMPOTENCY_KEY_REUSED" },
    });

    const wallet = await database
      .collection<PhaseOneWalletDocument>("wallets")
      .findOne({ userId: userA, asset: "IRR" });
    expect(wallet?.availableBalance.toString()).toBe("125");
  });

  it("executes concurrent duplicate adjustments once and replays the result", async () => {
    const request = {
      userId: userA,
      currency: "IRR" as const,
      amount: "250",
      reason: "Concurrent idempotency test",
    };
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        wallets.adjustment(request, "adjustment-concurrent"),
      ),
    );

    expect(
      results.every(
        (result) => result.adjustmentId === results[0].adjustmentId,
      ),
    ).toBe(true);
    expect(
      await database
        .collection<PhaseOneWalletDocument>("wallets")
        .findOne({ userId: userA, asset: "IRR" }),
    ).toMatchObject({
      availableBalance: Decimal128.fromString("250"),
    });
    expect(
      await database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .countDocuments({
          userId: userA,
          referenceType: "ADJUSTMENT",
        }),
    ).toBe(2);
  });

  it("keeps concurrent credits and debits on one wallet balanced", async () => {
    await seedWallet(userA, "100000", "0");
    await recordWalletBalances(userA, "100000", "0");

    await Promise.all([
      ...Array.from({ length: 6 }, (_, index) =>
        wallets.adjustment(
          {
            userId: userA,
            currency: "IRR",
            amount: "100",
            reason: "Concurrent credit",
          },
          `same-wallet-credit-${index}`,
        ),
      ),
      ...Array.from({ length: 6 }, (_, index) =>
        wallets.reserve({
          userId: userA,
          currency: "IRR",
          amount: "7000",
          referenceId: `same-wallet-reserve-${index}`,
          description: "Concurrent debit",
        }),
      ),
    ]);

    await expect(
      database
        .collection<WalletDocument>("wallets")
        .findOne({ user_id: userA, currency: "IRR" }),
    ).resolves.toMatchObject({
      available_balance: Decimal128.fromString("58600"),
      reserved_balance: Decimal128.fromString("42000"),
    });
    await expect(
      service.scan(new ReconciliationQueryInput()),
    ).resolves.toMatchObject({
      discrepancies: [],
    });
  });

  it("applies concurrent updates to different wallets without cross-effects", async () => {
    await Promise.all([
      wallets.adjustment(
        {
          userId: userA,
          currency: "IRR",
          amount: "101",
          reason: "Concurrent separate wallet",
        },
        "different-wallet-a",
      ),
      wallets.adjustment(
        {
          userId: userB,
          currency: "IRR",
          amount: "203",
          reason: "Concurrent separate wallet",
        },
        "different-wallet-b",
      ),
    ]);

    await expect(
      database
        .collection<PhaseOneWalletDocument>("wallets")
        .findOne({ userId: userA, asset: "IRR" }),
    ).resolves.toMatchObject({
      availableBalance: Decimal128.fromString("101"),
    });
    await expect(
      database
        .collection<PhaseOneWalletDocument>("wallets")
        .findOne({ userId: userB, asset: "IRR" }),
    ).resolves.toMatchObject({
      availableBalance: Decimal128.fromString("203"),
    });
    await expect(
      service.scan(new ReconciliationQueryInput()),
    ).resolves.toMatchObject({
      discrepancies: [],
    });
  });

  it("isolates concurrent updates to different currencies for one user", async () => {
    await Promise.all([
      wallets.adjustment(
        {
          userId: userA,
          currency: "IRR",
          amount: "11",
          reason: "Concurrent currency update",
        },
        "different-currency-irr",
      ),
      wallets.adjustment(
        {
          userId: userA,
          currency: "USDT",
          amount: "3.25",
          reason: "Concurrent currency update",
        },
        "different-currency-usdt",
      ),
    ]);

    await expect(
      database
        .collection<PhaseOneWalletDocument>("wallets")
        .findOne({ userId: userA, asset: "IRR" }),
    ).resolves.toMatchObject({
      availableBalance: Decimal128.fromString("11"),
    });
    await expect(
      database
        .collection<WalletDocument>("wallets")
        .findOne({ user_id: userA, currency: "USDT" }),
    ).resolves.toMatchObject({
      available_balance: Decimal128.fromString("3.25"),
    });
    await expect(
      service.scan(new ReconciliationQueryInput()),
    ).resolves.toMatchObject({
      discrepancies: [],
    });
  });

  it("allows only affordable competing debits and records no partial effects", async () => {
    await seedWallet(userA, "100", "0");
    await recordWalletBalances(userA, "100", "0");

    const results = await Promise.allSettled([
      wallets.reserve({
        userId: userA,
        currency: "IRR",
        amount: "60",
        referenceId: "competing-reserve-1",
        description: "Competing debit",
      }),
      wallets.reserve({
        userId: userA,
        currency: "IRR",
        amount: "60",
        referenceId: "competing-reserve-2",
        description: "Competing debit",
      }),
    ]);

    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(rejected?.reason).toMatchObject({
      response: { code: "INSUFFICIENT_FUNDS" },
    });

    await expect(
      database
        .collection<WalletDocument>("wallets")
        .findOne({ user_id: userA, currency: "IRR" }),
    ).resolves.toMatchObject({
      available_balance: Decimal128.fromString("40"),
      reserved_balance: Decimal128.fromString("60"),
    });
    expect(
      await database
        .collection<LedgerEntryDocument>("ledger_entries")
        .countDocuments({
          related_user_id: userA,
          reference_type: "WALLET_RESERVATION",
        }),
    ).toBe(2);
    await expect(
      service.scan(new ReconciliationQueryInput()),
    ).resolves.toMatchObject({
      discrepancies: [],
    });
  });

  it("rolls back wallet and ledger writes after failure and allows retry", async () => {
    const originalRecord = jest
      .spyOn(ledger, "recordTransaction")
      .mockRejectedValueOnce(new Error("ledger insert failed"));
    const request = {
      userId: userA,
      currency: "IRR" as const,
      amount: "400",
      reason: "Retry after transaction failure",
    };

    await expect(
      wallets.adjustment(request, "adjustment-retry"),
    ).rejects.toThrow("ledger insert failed");
    expect(
      await database
        .collection<PhaseOneWalletDocument>("wallets")
        .findOne({ userId: userA, asset: "IRR" }),
    ).toBeNull();
    expect(
      await database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .countDocuments({ userId: userA }),
    ).toBe(0);
    expect(
      await database
        .collection<IdempotencyDocument>("idempotency_keys")
        .findOne({
          scope: "POST:/internal/adjustments",
          key: "adjustment-retry",
        }),
    ).toBeNull();

    originalRecord.mockRestore();
    const result = await wallets.adjustment(request, "adjustment-retry");
    expect(result.status).toBe("SUCCEEDED");
    expect(
      await database
        .collection<PhaseOneWalletDocument>("wallets")
        .findOne({ userId: userA, asset: "IRR" }),
    ).toMatchObject({
      availableBalance: Decimal128.fromString("400"),
    });
    expect(await service.scan(new ReconciliationQueryInput())).toMatchObject({
      discrepancies: [],
    });
  });

  it("keeps concurrent distinct adjustments consistent with the ledger", async () => {
    const requests = [
      { amount: "5", key: "distinct-adjustment-1" },
      { amount: "7", key: "distinct-adjustment-2" },
      { amount: "9", key: "distinct-adjustment-3" },
    ];

    await Promise.all(
      requests.map(({ amount, key }) =>
        wallets.adjustment(
          {
            userId: userA,
            currency: "IRR",
            amount,
            reason: "Concurrent wallet update",
          },
          key,
        ),
      ),
    );

    expect(
      await database
        .collection<PhaseOneWalletDocument>("wallets")
        .findOne({ userId: userA, asset: "IRR" }),
    ).toMatchObject({
      availableBalance: Decimal128.fromString("21"),
    });
    expect(await service.scan(new ReconciliationQueryInput())).toMatchObject({
      discrepancies: [],
    });
  });

  it("retries a transaction callback after a replica-set write conflict", async () => {
    await seedWallet(userA, "0", "0");
    let callbackAttempts = 0;
    let firstReaders = 0;
    let releaseReaders!: () => void;
    const bothReadersReady = new Promise<void>((resolve) => {
      releaseReaders = resolve;
    });

    const incrementInTransaction = (referenceId: string) =>
      database.transaction(async (session) => {
        callbackAttempts += 1;
        const wallet = await database
          .collection<WalletDocument>("wallets")
          .findOne({ user_id: userA, currency: "IRR" }, { session });
        if (!wallet) throw new Error("Conflict-test wallet was not found");

        if (firstReaders < 2) {
          firstReaders += 1;
          if (firstReaders === 2) releaseReaders();
          await bothReadersReady;
        }

        await database
          .collection<WalletDocument>("wallets")
          .updateOne(
            { _id: wallet._id },
            { $inc: { available_balance: Decimal128.fromString("1") } },
            { session },
          );
        await ledger.record(session, {
          entries: [
            {
              account: "ADJUSTMENT_CLEARING",
              amount: "1",
              currency: "IRR",
              side: "DEBIT",
            },
            {
              account: "USER_WALLET_AVAILABLE",
              userId: userA,
              amount: "1",
              currency: "IRR",
              side: "CREDIT",
            },
          ],
          referenceType: "TRANSACTION_RETRY_TEST",
          referenceId,
          userId: userA,
          description: "Replica-set write conflict retry",
        });
      });

    await Promise.all([
      incrementInTransaction("transaction-retry-a"),
      incrementInTransaction("transaction-retry-b"),
    ]);

    expect(callbackAttempts).toBeGreaterThan(2);
    await expect(
      database
        .collection<WalletDocument>("wallets")
        .findOne({ user_id: userA, currency: "IRR" }),
    ).resolves.toMatchObject({
      available_balance: Decimal128.fromString("2"),
    });
    expect(
      await database
        .collection<LedgerEntryDocument>("ledger_entries")
        .countDocuments({ reference_type: "TRANSACTION_RETRY_TEST" }),
    ).toBe(4);
    await expect(
      service.scan(new ReconciliationQueryInput()),
    ).resolves.toMatchObject({
      discrepancies: [],
    });
  });

  it("persists terminal HTTP failures as FAILED idempotency results", async () => {
    const request = {
      userId: userA,
      currency: "IRR" as const,
      amount: "0",
      reason: "Rejected amount",
    };

    await expect(
      wallets.adjustment(request, "adjustment-terminal-failure"),
    ).rejects.toMatchObject({ response: { code: "INVALID_AMOUNT" } });
    await expect(
      wallets.adjustment(request, "adjustment-terminal-failure"),
    ).rejects.toMatchObject({ response: { code: "INVALID_AMOUNT" } });
    await expect(
      database.collection<IdempotencyDocument>("idempotency_keys").findOne({
        scope: "POST:/internal/adjustments",
        key: "adjustment-terminal-failure",
      }),
    ).resolves.toMatchObject({ status: "FAILED" });
  });

  it("reconciles canonical assets and preserves Decimal128 precision", async () => {
    const available = "0.1234567890123456789012345678901234";
    const reserved = "0.0000000000000000000000000000000001";
    await seedCanonicalWallet(userA, "GOLD", available, reserved);
    await recordCanonicalOpeningBalance(userA, "GOLD", available, reserved);
    const walletsBefore = await database.collection("wallets").countDocuments();
    const entriesBefore = await database
      .collection("ledger_entries")
      .countDocuments();

    await expect(service.scan(new ReconciliationQueryInput())).resolves.toEqual(
      {
        discrepancies: [],
        nextCursor: null,
      },
    );
    expect(await database.collection("wallets").countDocuments()).toBe(
      walletsBefore,
    );
    expect(await database.collection("ledger_entries").countDocuments()).toBe(
      entriesBefore,
    );
  });

  it("reports precise canonical bucket differences and a missing opening balance", async () => {
    await seedCanonicalWallet(
      userA,
      "IRR",
      "0.1234567890123456789012345678901235",
      "0.25",
    );
    const transactionId = `${userA}-IRR-partial-opening`;
    await database
      .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
      .insertMany([
        {
          _id: `${transactionId}-debit`,
          transactionId,
          userId: userA,
          asset: "IRR",
          account: "SYSTEM_CLEARING",
          entryType: "DEBIT",
          amount: Decimal128.fromString("0.1234567890123456789012345678901234"),
          referenceType: "MANUAL_IMPORT",
          referenceId: "canonical-precision-import",
          description: "Canonical precision fixture",
          createdAt: new Date("2026-01-01T00:00:00Z"),
        },
        {
          _id: `${transactionId}-available`,
          transactionId,
          userId: userA,
          asset: "IRR",
          account: "USER_WALLET_AVAILABLE",
          entryType: "CREDIT",
          amount: Decimal128.fromString("0.1234567890123456789012345678901234"),
          referenceType: "MANUAL_IMPORT",
          referenceId: "canonical-precision-import",
          description: "Canonical precision fixture",
          createdAt: new Date("2026-01-01T00:00:00Z"),
        },
      ]);

    await expect(service.scan(new ReconciliationQueryInput())).resolves.toEqual(
      {
        discrepancies: [
          {
            userId: userA,
            asset: "IRR",
            balanceType: "available",
            recordedBalance: "0.1234567890123456789012345678901235",
            calculatedBalance: "0.1234567890123456789012345678901234",
            difference: "0.0000000000000000000000000000000001",
            reason: "MISSING_OPENING_BALANCE",
          },
          {
            userId: userA,
            asset: "IRR",
            balanceType: "reserved",
            recordedBalance: "0.25",
            calculatedBalance: "0",
            difference: "0.25",
          },
        ],
        nextCursor: null,
      },
    );
  });

  it("reports canonical ledger-only wallet balances", async () => {
    await recordCanonicalOpeningBalance(
      userB,
      "GOLD",
      "600.0000000000000001",
      "0",
    );

    await expect(service.scan(new ReconciliationQueryInput())).resolves.toEqual(
      {
        discrepancies: [
          {
            userId: userB,
            asset: "GOLD",
            balanceType: "available",
            recordedBalance: "0",
            calculatedBalance: "600.0000000000000001",
            difference: "-600.0000000000000001",
          },
        ],
        nextCursor: null,
      },
    );
  });
});
