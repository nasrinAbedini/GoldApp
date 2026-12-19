import { Decimal128 } from "mongodb";
import { MongoDatabase } from "../src/database/database.module";
import {
  PhaseOneLedgerEntryDocument,
  PhaseOneWalletDocument,
  UserDocument,
} from "../src/database/documents";
import { LedgerService } from "../src/ledger/ledger.service";
import { IdempotencyService } from "../src/idempotency/idempotency.service";
import { WalletService } from "../src/wallet/wallet.service";
import { UserProvisioningService } from "../src/users/user-provisioning.service";
import { requireTestMongoUri } from "./test-mongodb";

const testUri = requireTestMongoUri();

const userA = "31111111-1111-4111-8111-111111111111";
const userB = "32222222-2222-4222-8222-222222222222";
const userC = "33333333-3333-4333-8333-333333333333";
const userD = "34444444-4444-4444-8444-444444444444";
const userIds = [userA, userB, userC, userD];
const userFilter = { _id: { $in: userIds } };

describe("Phase 2 user and wallet provisioning (MongoDB replica set)", () => {
  let database: MongoDatabase;
  let service: UserProvisioningService;
  let originalMongoUri: string | undefined;
  let originalDatabaseName: string | undefined;

  beforeAll(async () => {
    originalMongoUri = process.env.MONGODB_URI;
    originalDatabaseName = process.env.MONGODB_DATABASE;
    process.env.MONGODB_URI = testUri;
    delete process.env.MONGODB_DATABASE;
    database = new MongoDatabase();
    await database.onModuleInit();
    const ledger = new LedgerService(database);
    const wallets = new WalletService(
      database,
      ledger,
      new IdempotencyService(database),
    );
    service = new UserProvisioningService(database, wallets, ledger);
  });

  beforeEach(async () => {
    await database.collection<UserDocument>("users").deleteMany(userFilter);
    await database
      .collection<PhaseOneWalletDocument>("wallets")
      .deleteMany({ userId: { $in: userIds } });
    await database
      .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
      .deleteMany({ userId: { $in: userIds } });
  });

  afterAll(async () => {
    if (database) {
      await database.collection<UserDocument>("users").deleteMany(userFilter);
      await database
        .collection("wallets")
        .deleteMany({ userId: { $in: userIds } });
      await database
        .collection("ledger_entries")
        .deleteMany({ userId: { $in: userIds } });
      await database.onModuleDestroy();
    }
    if (originalMongoUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = originalMongoUri;
    if (originalDatabaseName === undefined) delete process.env.MONGODB_DATABASE;
    else process.env.MONGODB_DATABASE = originalDatabaseName;
  });

  it("provisions a user with exactly IRR and GOLD wallets and opening entries", async () => {
    const result = await service.provision(
      { userId: userA, name: "Phase Two User" },
      {
        IRR: "90071992547409931234567890",
        GOLD: "0.1234567890123456789012345678901234",
      },
    );

    expect(result.wallets.map((wallet) => wallet.asset).sort()).toEqual([
      "GOLD",
      "IRR",
    ]);
    expect(
      result.wallets.find((wallet) => wallet.asset === "IRR")?.availableBalance,
    ).toBe("90071992547409931234567890");
    expect(
      result.wallets.find((wallet) => wallet.asset === "GOLD")
        ?.availableBalance,
    ).toBe("0.1234567890123456789012345678901234");
    const storedGold = await database
      .collection<PhaseOneWalletDocument>("wallets")
      .findOne({ userId: userA, asset: "GOLD" });
    expect(storedGold?.availableBalance).toBeInstanceOf(Decimal128);
    expect(storedGold?.reservedBalance.toString()).toBe("0");
    expect(storedGold?.availableBalance.toString()).toBe(
      "0.1234567890123456789012345678901234",
    );
    expect(
      await database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .countDocuments({ userId: userA, referenceType: "OPENING_BALANCE" }),
    ).toBe(4);
  });

  it("is idempotent and does not reset changed wallet balances", async () => {
    await service.provision(
      { userId: userA, name: "Repeat User" },
      { IRR: "1250.50", GOLD: "2.5" },
    );
    const wallets = database.collection<PhaseOneWalletDocument>("wallets");
    await wallets.updateOne(
      { userId: userA, asset: "IRR" },
      { $set: { availableBalance: Decimal128.fromString("9876.54321") } },
    );

    const result = await service.provision(
      { userId: userA, name: "Repeat User" },
      { IRR: "1", GOLD: "1" },
    );

    expect(
      await database
        .collection<UserDocument>("users")
        .countDocuments(userFilter),
    ).toBe(1);
    expect(await wallets.countDocuments({ userId: userA })).toBe(2);
    expect(
      result.wallets.find((wallet) => wallet.asset === "IRR")?.availableBalance,
    ).toBe("9876.54321");
    expect(
      await database
        .collection("ledger_entries")
        .countDocuments({ userId: userA, referenceType: "OPENING_BALANCE" }),
    ).toBe(4);
  });

  it("allows different users to own the same asset", async () => {
    await service.provision({ userId: userA, name: "First User" });
    await service.provision({ userId: userB, name: "Second User" });
    expect(
      await database
        .collection<PhaseOneWalletDocument>("wallets")
        .countDocuments({ asset: "GOLD", userId: { $in: [userA, userB] } }),
    ).toBe(2);
  });

  it("rejects invalid user input and negative balances without writing", async () => {
    await expect(
      service.provision({ userId: "bad-id", name: "Invalid" }),
    ).rejects.toMatchObject({ response: { code: "INVALID_USER_ID" } });
    await expect(
      service.provision({ userId: userA, name: "   " }),
    ).rejects.toMatchObject({ response: { code: "INVALID_USER_NAME" } });
    await expect(
      service.provision(
        { userId: userA, name: "Negative" },
        { IRR: "-1", GOLD: "0" },
      ),
    ).rejects.toThrow(
      "IRR initial balance must be a non-negative decimal string",
    );
    expect(
      await database
        .collection<UserDocument>("users")
        .countDocuments(userFilter),
    ).toBe(0);
  });

  it("rejects a conflicting name for an already provisioned stable ID", async () => {
    await service.provision({ userId: userA, name: "Original Name" });
    await expect(
      service.provision({ userId: userA, name: "Different Name" }),
    ).rejects.toMatchObject({
      response: { code: "USER_ID_ALREADY_PROVISIONED" },
    });
  });

  it("rolls back user and wallets if opening ledger insertion fails", async () => {
    const referenceId = `${userC}:IRR`;
    await database
      .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
      .insertOne({
        _id: "phase2-conflicting-opening-leg",
        transactionId: "phase2-conflicting-opening-transaction",
        userId: userC,
        asset: "IRR",
        account: "SYSTEM_CLEARING",
        entryType: "DEBIT",
        amount: Decimal128.fromString("1"),
        referenceType: "OPENING_BALANCE",
        referenceId,
        description: "Conflict fixture",
        createdAt: new Date(),
      });

    await expect(
      service.provision(
        { userId: userC, name: "Rollback User" },
        { IRR: "1", GOLD: "0" },
      ),
    ).rejects.toMatchObject({
      response: { code: "DUPLICATE_LEDGER_ENTRY" },
    });
    expect(
      await database
        .collection<UserDocument>("users")
        .countDocuments({ _id: userC }),
    ).toBe(0);
    expect(
      await database
        .collection<PhaseOneWalletDocument>("wallets")
        .countDocuments({ userId: userC }),
    ).toBe(0);
  });

  it("retrieves both wallets and one exact wallet by asset", async () => {
    await service.provision(
      { userId: userD, name: "Retrieval User" },
      { IRR: "100.125", GOLD: "0.0000000000000000001" },
    );
    const wallets = new WalletService(
      database,
      new LedgerService(database),
      new IdempotencyService(database),
    );
    expect(await wallets.getProvisionedWallets(userD)).toHaveLength(2);
    expect(
      (await wallets.getProvisionedWallet(userD, "GOLD")).availableBalance,
    ).toBe("1E-19");
  });
});
