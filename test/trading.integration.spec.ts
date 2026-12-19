import { Decimal128 } from "mongodb";
import {
  decimalToString,
  parseExactDecimal,
} from "../src/common/exact-decimal";
import { MongoDatabase } from "../src/database/database.module";
import {
  PhaseOneLedgerEntryDocument,
  PhaseOneWalletDocument,
  UserDocument,
} from "../src/database/documents";
import { IdempotencyService } from "../src/idempotency/idempotency.service";
import { LedgerService } from "../src/ledger/ledger.service";
import { ReconciliationService } from "../src/reconciliation/reconciliation.service";
import { ReconciliationQueryInput } from "../src/reconciliation/dto/input/reconciliation-query.input";
import {
  MockGoldProvider,
  MockProviderScenario,
} from "../src/trading/mock-gold-provider.service";
import { TradingService } from "../src/trading/trading.service";
import { requireTestMongoUri } from "./test-mongodb";
import { GOLD_PRICE_PER_GRAM } from "../src/trading/gold-price";

const testUri = requireTestMongoUri();
const userId = "51111111-1111-4111-8111-111111111111";
const reconciliationFixtureUserId = "22222222-2222-4222-8222-222222222222";

describe("GOLD trading workflow (MongoDB replica set)", () => {
  let database: MongoDatabase;
  let ledger: LedgerService;
  let idempotency: IdempotencyService;
  let provider: MockGoldProvider;
  let trading: TradingService;
  let reconciliation: ReconciliationService;
  let originalMongoUri: string | undefined;
  let originalDatabaseName: string | undefined;

  beforeAll(async () => {
    originalMongoUri = process.env.MONGODB_URI;
    originalDatabaseName = process.env.MONGODB_DATABASE;
    process.env.MONGODB_URI = testUri;
    delete process.env.MONGODB_DATABASE;
    createServices();
    await database.onModuleInit();
  });

  beforeEach(async () => {
    await clearUserData();
    await clearReconciliationFixture();
    await seedWallets("1000000", "0");
  });

  afterEach(async () => {
    await clearUserData();
    await clearReconciliationFixture();
  });

  afterAll(async () => {
    await clearUserData();
    await database?.onModuleDestroy();
    if (originalMongoUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = originalMongoUri;
    if (originalDatabaseName === undefined) delete process.env.MONGODB_DATABASE;
    else process.env.MONGODB_DATABASE = originalDatabaseName;
  });

  function createServices() {
    database = new MongoDatabase();
    ledger = new LedgerService(database);
    idempotency = new IdempotencyService(database);
    provider = new MockGoldProvider(database);
    trading = new TradingService(database, ledger, idempotency, provider);
    reconciliation = new ReconciliationService(database);
  }

  async function clearUserData() {
    if (!database) return;
    const orders = database.collection("orders");
    const ids = await orders
      .find({ userId })
      .project<{ _id: string }>({ _id: 1 })
      .toArray();
    await database.collection("mock_provider_orders").deleteMany({
      orderId: { $in: ids.map((order) => order._id) },
    });
    await orders.deleteMany({ userId });
    await database.collection("ledger_entries").deleteMany({ userId });
    await database.collection("idempotency_keys").deleteMany({
      scope: { $regex: userId },
    });
    await database.collection("wallets").deleteMany({ userId });
    await database
      .collection<UserDocument>("users")
      .deleteMany({ _id: userId });
  }

  async function clearReconciliationFixture() {
    await database.collection("ledger_entries").deleteMany({
      userId: reconciliationFixtureUserId,
    });
    await database.collection("wallets").deleteMany({
      userId: reconciliationFixtureUserId,
    });
  }

  async function seedWallets(irr: string, gold: string) {
    const now = new Date();
    await database.collection<UserDocument>("users").insertOne({
      _id: userId,
      name: "Trading Integration User",
      createdAt: now,
      updatedAt: now,
    });
    await database.collection<PhaseOneWalletDocument>("wallets").insertMany([
      {
        _id: `${userId}-IRR`,
        userId,
        asset: "IRR",
        availableBalance: Decimal128.fromString(irr),
        reservedBalance: Decimal128.fromString("0"),
        createdAt: now,
        updatedAt: now,
      },
      {
        _id: `${userId}-GOLD`,
        userId,
        asset: "GOLD",
        availableBalance: Decimal128.fromString(gold),
        reservedBalance: Decimal128.fromString("0"),
        createdAt: now,
        updatedAt: now,
      },
    ]);
    for (const [asset, value] of [
      ["IRR", irr],
      ["GOLD", gold],
    ] as const) {
      if (Decimal128.fromString(value).toString() === "0") continue;
      await database.transaction((session) =>
        ledger.recordOpeningBalance(session, {
          userId,
          asset,
          amount: value,
          referenceId: `trading-opening-${userId}-${asset}`,
          description: "Trading integration opening balance",
        }),
      );
    }
  }

  async function expectReconciled() {
    await expect(
      reconciliation.scan(new ReconciliationQueryInput()),
    ).resolves.toMatchObject({ discrepancies: [] });
  }

  async function wallet(asset: "IRR" | "GOLD") {
    const result = await database
      .collection<PhaseOneWalletDocument>("wallets")
      .findOne({ userId, asset });
    if (!result) throw new Error(`Missing ${asset} wallet fixture`);
    return result;
  }

  async function balance(
    asset: "IRR" | "GOLD",
    bucket: "availableBalance" | "reservedBalance",
  ) {
    return decimalToString(
      parseExactDecimal((await wallet(asset))[bucket].toString()),
    );
  }

  function useScenario(scenario: MockProviderScenario) {
    provider.setNextScenario(scenario);
  }

  it("buys GOLD only after provider success and reconciles both assets", async () => {
    const order = await trading.buy(
      { userId, goldAmount: "0.01" },
      "buy-success",
    );

    expect(order).toMatchObject({
      type: "BUY",
      status: "SUCCEEDED",
      goldAmount: "0.01",
      pricePerGramIrr: GOLD_PRICE_PER_GRAM,
      totalPriceIrr: "950000",
      roundingDustIrr: "0",
    });
    expect(await balance("IRR", "availableBalance")).toBe("50000");
    expect(await balance("IRR", "reservedBalance")).toBe("0");
    expect(await balance("GOLD", "availableBalance")).toBe("0.01");
    await expectReconciled();
  });

  it("sells available GOLD and credits IRR after provider success", async () => {
    await clearUserData();
    await seedWallets("0", "2");
    const order = await trading.sell(
      { userId, goldAmount: "1.25" },
      "sell-success",
    );

    expect(order).toMatchObject({
      type: "SELL",
      status: "SUCCEEDED",
      goldAmount: "1.25",
      pricePerGramIrr: GOLD_PRICE_PER_GRAM,
      totalPriceIrr: "118750000",
    });
    expect(await balance("GOLD", "availableBalance")).toBe("0.75");
    expect(await balance("GOLD", "reservedBalance")).toBe("0");
    expect(await balance("IRR", "availableBalance")).toBe("118750000");
    await expectReconciled();
  });

  it("rejects insufficient IRR and GOLD without creating financial effects", async () => {
    await expect(
      trading.buy(
        { userId, goldAmount: "1" },
        "buy-insufficient",
      ),
    ).rejects.toMatchObject({ response: { code: "INSUFFICIENT_IRR_BALANCE" } });
    await expect(
      trading.sell(
        { userId, goldAmount: "1" },
        "sell-insufficient",
      ),
    ).rejects.toMatchObject({
      response: { code: "INSUFFICIENT_GOLD_BALANCE" },
    });
    expect(await database.collection("orders").countDocuments({ userId })).toBe(
      0,
    );
    expectReconciled();
  });

  it("releases BUY funds after a definitive provider rejection", async () => {
    useScenario("REJECTION");
    const order = await trading.buy(
      { userId, goldAmount: "0.01" },
      "buy-rejected",
    );

    expect(order.status).toBe("FAILED");
    expect(order.stateTransitions.map((transition) => transition.to)).toEqual([
      "PENDING",
      "RESERVED",
      "PROCESSING",
      "FAILED",
    ]);
    expect(await balance("IRR", "availableBalance")).toBe("1000000");
    expect(await balance("IRR", "reservedBalance")).toBe("0");
    expectReconciled();
  });

  it("releases SELL GOLD after a definitive provider rejection", async () => {
    await clearUserData();
    await seedWallets("0", "2");
    useScenario("REJECTION");
    const order = await trading.sell(
      { userId, goldAmount: "0.01" },
      "sell-rejected",
    );

    expect(order.status).toBe("FAILED");
    expect(await balance("GOLD", "availableBalance")).toBe("2");
    expect(await balance("GOLD", "reservedBalance")).toBe("0");
    expectReconciled();
  });

  it("retains reservation after success without response, then recovers by provider inquiry", async () => {
    useScenario("SUCCESS_NO_RESPONSE");
    const pending = await trading.buy(
      { userId, goldAmount: "0.01" },
      "buy-no-response",
    );

    expect(pending.status).toBe("UNKNOWN");
    expect(pending.pricePerGramIrr).toBe(GOLD_PRICE_PER_GRAM);
    expect(await balance("IRR", "availableBalance")).toBe("50000");
    expect(await balance("IRR", "reservedBalance")).toBe("950000");
    expect(await provider.inquire(pending.orderId)).toMatchObject({
      status: "EXECUTED",
    });
    await expectReconciled();

    await trading.recoverPendingOrders();
    await expect(
      trading.getOrder(userId, pending.orderId),
    ).resolves.toMatchObject({ status: "SUCCEEDED" });
    expect(await balance("GOLD", "availableBalance")).toBe("0.01");
    expectReconciled();
  });

  it("releases reservation on a connection failure known to precede provider execution", async () => {
    useScenario("CONNECTION_FAILURE");
    const order = await trading.buy(
      { userId, goldAmount: "0.01" },
      "buy-connection-failure",
    );

    expect(order.status).toBe("FAILED");
    expect(order.failureReason).toBe(
      "PROVIDER_CONNECTION_FAILED_BEFORE_EXECUTION",
    );
    expect(
      await database.collection("mock_provider_orders").countDocuments(),
    ).toBe(0);
    expect(await balance("IRR", "availableBalance")).toBe("1000000");
    expect(await balance("IRR", "reservedBalance")).toBe("0");
    expectReconciled();
  });

  it("recovers an unresolved order using its persisted original price", async () => {
    await clearUserData();
    await seedWallets("0", "1");
    useScenario("SUCCESS_NO_RESPONSE");
    const pending = await trading.sell(
      { userId, goldAmount: "0.01" },
      "sell-restart-recovery",
    );
    expect(pending.status).toBe("UNKNOWN");
    expect(pending.pricePerGramIrr).toBe(GOLD_PRICE_PER_GRAM);

    await database.onModuleDestroy();
    createServices();
    await database.onModuleInit();
    expect(await trading.recoverPendingOrders()).toBe(1);

    await expect(
      trading.getOrder(userId, pending.orderId),
    ).resolves.toMatchObject({ status: "SUCCEEDED" });
    expect(await balance("GOLD", "reservedBalance")).toBe("0");
    expect(await balance("IRR", "availableBalance")).toBe("950000");
    expectReconciled();
  });

  it("handles concurrent duplicate requests and prevents duplicate provider execution or settlement", async () => {
    const request = {
      userId,
      goldAmount: "0.01",
    };
    const orders = await Promise.all(
      Array.from({ length: 8 }, () => trading.buy(request, "same-buy-key")),
    );

    expect(new Set(orders.map((order) => order.orderId)).size).toBe(1);
    expect(orders.every((order) => order.status === "SUCCEEDED")).toBe(true);
    expect(await database.collection("orders").countDocuments({ userId })).toBe(
      1,
    );
    expect(
      await database
        .collection("mock_provider_orders")
        .countDocuments({ orderId: orders[0].orderId }),
    ).toBe(1);
    const entries = await database
      .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
      .countDocuments({ userId, referenceId: orders[0].orderId });
    expect(entries).toBe(6);

    await trading.recoverPendingOrders();
    await trading.recoverPendingOrders();
    expect(
      await database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .countDocuments({ userId, referenceId: orders[0].orderId }),
    ).toBe(6);
    expectReconciled();
  });

  it("rejects a changed goldAmount when a request reuses an idempotency key", async () => {
    const first = await trading.buy(
      { userId, goldAmount: "0.01" },
      "changed-buy-payload",
    );
    await expect(
      trading.buy({ userId, goldAmount: "0.02" }, "changed-buy-payload"),
    ).rejects.toMatchObject({
      response: { code: "IDEMPOTENCY_KEY_REUSED" },
    });
    expect(await database.collection("orders").countDocuments({ userId })).toBe(
      1,
    );
    expect(
      await database
        .collection("mock_provider_orders")
        .countDocuments({ orderId: first.orderId }),
    ).toBe(1);
    await expectReconciled();
  });

  it("allows only 10 of 100 concurrent 1-gram SELL requests with 10 grams available", async () => {
    await clearUserData();
    await seedWallets("0", "10");
    const results = await Promise.allSettled(
      Array.from({ length: 100 }, (_, index) =>
        trading.sell(
          { userId, goldAmount: "1" },
          `concurrent-sell-${index}`,
        ),
      ),
    );
    const successes = results.filter(
      (result) =>
        result.status === "fulfilled" && result.value.status === "SUCCEEDED",
    );
    const failures = results.filter((result) => result.status === "rejected");

    expect(successes).toHaveLength(10);
    expect(failures).toHaveLength(90);
    expect(await balance("GOLD", "availableBalance")).toBe("0");
    expect(await balance("GOLD", "reservedBalance")).toBe("0");
    expect(await balance("IRR", "availableBalance")).toBe(
      (10n * BigInt(GOLD_PRICE_PER_GRAM)).toString(),
    );
    expect(
      await database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .countDocuments({
          userId,
          asset: "GOLD",
          account: "USER_WALLET_RESERVED",
        }),
    ).toBe(20);
    await expectReconciled();
  }, 120_000);
});
