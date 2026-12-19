import { Decimal128, Document } from "mongodb";
import { MongoDatabase } from "../src/database/database.module";
import { requireTestMongoUri } from "./test-mongodb";

type TestDocument = Document & { _id: string };
const testUri = requireTestMongoUri();

const prefix = "phase1-schema-test-";
const canonicalCollections = [
  "wallets",
  "ledger_entries",
  "orders",
  "idempotency_keys",
];

describe("Phase 1 schema indexes and MongoDB validation", () => {
  let database: MongoDatabase;
  let originalMongoUri: string | undefined;
  let originalDatabaseName: string | undefined;

  beforeAll(async () => {
    originalMongoUri = process.env.MONGODB_URI;
    originalDatabaseName = process.env.MONGODB_DATABASE;
    process.env.MONGODB_URI = testUri;
    delete process.env.MONGODB_DATABASE;
    database = new MongoDatabase();
    await database.onModuleInit();
  });

  beforeEach(async () => {
    for (const name of ["users", ...canonicalCollections]) {
      await database
        .collection<TestDocument>(name)
        .deleteMany({ _id: { $regex: `^${prefix}` } });
    }
  });

  afterAll(async () => {
    if (database) {
      for (const name of ["users", ...canonicalCollections]) {
        await database
          .collection<TestDocument>(name)
          .deleteMany({ _id: { $regex: `^${prefix}` } });
      }
      await database.onModuleDestroy();
    }
    if (originalMongoUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = originalMongoUri;
    if (originalDatabaseName === undefined) delete process.env.MONGODB_DATABASE;
    else process.env.MONGODB_DATABASE = originalDatabaseName;
  });

  it("creates user documents with the minimal required fields", async () => {
    await database.collection<TestDocument>("users").insertOne({
      _id: `${prefix}user`,
      name: "Schema Test",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });

  it("enforces the unique userId and asset wallet index", async () => {
    const wallets = database.collection<TestDocument>("wallets");
    const base = {
      userId: `${prefix}wallet-user`,
      asset: "IRR",
      availableBalance: Decimal128.fromString("0"),
      reservedBalance: Decimal128.fromString("0"),
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await wallets.insertOne({ _id: `${prefix}wallet-1`, ...base });

    await expect(
      wallets.insertOne({ _id: `${prefix}wallet-2`, ...base }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it("rejects invalid assets and negative wallet balances at the database", async () => {
    const wallets = database.collection<TestDocument>("wallets");
    const fields = {
      userId: `${prefix}invalid-wallet-user`,
      availableBalance: Decimal128.fromString("0"),
      reservedBalance: Decimal128.fromString("0"),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await expect(
      wallets.insertOne({
        _id: `${prefix}bad-asset`,
        ...fields,
        asset: "USDT",
      }),
    ).rejects.toMatchObject({ code: 121 });
    await expect(
      wallets.insertOne({
        _id: `${prefix}negative-wallet`,
        ...fields,
        asset: "GOLD",
        availableBalance: Decimal128.fromString("-1"),
      }),
    ).rejects.toMatchObject({ code: 121 });
  });

  it("enforces providerRequestId uniqueness when the value is present", async () => {
    const orders = database.collection<TestDocument>("orders");
    const base = {
      userId: `${prefix}order-user`,
      type: "BUY",
      status: "PENDING",
      asset: "GOLD",
      amount: Decimal128.fromString("1"),
      price: Decimal128.fromString("2"),
      totalPrice: Decimal128.fromString("2"),
      idempotencyKey: `${prefix}order-key`,
      providerRequestId: `${prefix}provider-request`,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await orders.insertOne({ _id: `${prefix}order-1`, ...base });
    await expect(
      orders.insertOne({ _id: `${prefix}order-2`, ...base }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it("enforces idempotency per user while allowing different users to reuse a key", async () => {
    const records = database.collection<TestDocument>("idempotency_keys");
    const base = {
      key: `${prefix}shared-key`,
      requestHash: "sha256-test-hash",
      operationType: "BUY",
      resourceId: null,
      status: "PROCESSING",
      response: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      expiresAt: null,
    };
    await records.insertOne({
      _id: `${prefix}idem-1`,
      userId: `${prefix}user-a`,
      ...base,
    });
    await expect(
      records.insertOne({
        _id: `${prefix}idem-2`,
        userId: `${prefix}user-a`,
        ...base,
      }),
    ).rejects.toMatchObject({ code: 11000 });
    await expect(
      records.insertOne({
        _id: `${prefix}idem-3`,
        userId: `${prefix}user-b`,
        ...base,
      }),
    ).resolves.toMatchObject({ acknowledged: true });
  });

  it("prevents duplicate canonical ledger event legs", async () => {
    const entries = database.collection<TestDocument>("ledger_entries");
    const base = {
      transactionId: `${prefix}transaction`,
      userId: `${prefix}ledger-user`,
      asset: "IRR",
      account: "USER_WALLET_AVAILABLE",
      entryType: "CREDIT",
      amount: Decimal128.fromString("1"),
      referenceType: "DEPOSIT",
      referenceId: `${prefix}deposit-reference`,
      description: "Test credit",
      createdAt: new Date(),
    };
    await entries.insertOne({ _id: `${prefix}ledger-1`, ...base });
    await expect(
      entries.insertOne({
        _id: `${prefix}ledger-2`,
        ...base,
        transactionId: `${prefix}retry-transaction`,
      }),
    ).rejects.toMatchObject({ code: 11000 });
  });
});
