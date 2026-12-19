import { Decimal128 } from "mongodb";
import { Mongoose } from "mongoose";
import {
  idempotencySchema,
  ledgerEntrySchema,
  orderSchema,
  userSchema,
  walletSchema,
} from "../src/database/schemas";

const mongoose = new Mongoose();
const User = mongoose.model("SchemaTestUser", userSchema);
const Wallet = mongoose.model("SchemaTestWallet", walletSchema);
const LedgerEntry = mongoose.model("SchemaTestLedgerEntry", ledgerEntrySchema);
const Order = mongoose.model("SchemaTestOrder", orderSchema);
const Idempotency = mongoose.model("SchemaTestIdempotency", idempotencySchema);
const createdAt = new Date("2026-01-01T00:00:00.000Z");
const decimal = (value: string) => Decimal128.fromString(value);

describe("Phase 1 Mongoose schemas", () => {
  it("accepts a valid minimal user", async () => {
    await expect(
      new User({
        _id: "user-1",
        name: "Nasrin",
        createdAt,
        updatedAt: createdAt,
      }).validate(),
    ).resolves.toBeUndefined();
  });

  it("accepts a valid wallet and defaults both balances to Decimal128 zero", async () => {
    const wallet = new Wallet({
      _id: "wallet-1",
      userId: "user-1",
      asset: "GOLD",
      createdAt,
      updatedAt: createdAt,
    });

    expect((wallet.availableBalance as Decimal128).toString()).toBe("0");
    expect((wallet.reservedBalance as Decimal128).toString()).toBe("0");
    await expect(wallet.validate()).resolves.toBeUndefined();
  });

  it("rejects an unsupported wallet asset", async () => {
    const wallet = new Wallet({
      _id: "wallet-2",
      userId: "user-1",
      asset: "USDT",
      availableBalance: decimal("0"),
      reservedBalance: decimal("0"),
      createdAt,
      updatedAt: createdAt,
    });

    await expect(wallet.validate()).rejects.toMatchObject({
      errors: { asset: expect.anything() },
    });
  });

  it("rejects negative wallet balances", async () => {
    const wallet = new Wallet({
      _id: "wallet-3",
      userId: "user-1",
      asset: "IRR",
      availableBalance: decimal("-0.01"),
      reservedBalance: decimal("0"),
      createdAt,
      updatedAt: createdAt,
    });

    await expect(wallet.validate()).rejects.toMatchObject({
      errors: { availableBalance: expect.anything() },
    });
  });

  it("accepts a valid positive Decimal128 ledger entry", async () => {
    const entry = new LedgerEntry({
      _id: "entry-1",
      transactionId: "transaction-1",
      userId: "user-1",
      asset: "IRR",
      account: "USER_WALLET_AVAILABLE",
      entryType: "CREDIT",
      amount: decimal("0.000000000000000000000001"),
      referenceType: "DEPOSIT",
      referenceId: "deposit-1",
      description: "Deposit credit",
      createdAt,
    });

    await expect(entry.validate()).resolves.toBeUndefined();
    expect((entry.amount as Decimal128).toString()).toBe("1E-24");
  });

  it("rejects zero ledger entry amount", async () => {
    const entry = new LedgerEntry({
      _id: "entry-2",
      transactionId: "transaction-2",
      userId: "user-1",
      asset: "IRR",
      account: "USER_WALLET_AVAILABLE",
      entryType: "CREDIT",
      amount: decimal("0"),
      referenceType: "DEPOSIT",
      referenceId: "deposit-2",
      description: "Deposit credit",
      createdAt,
    });

    await expect(entry.validate()).rejects.toMatchObject({
      errors: { amount: expect.anything() },
    });
  });

  it("rejects invalid canonical ledger asset, account, and direction", async () => {
    const base = {
      _id: "invalid-ledger-entry",
      transactionId: "invalid-ledger-transaction",
      userId: "11111111-1111-4111-8111-111111111115",
      asset: "IRR",
      account: "USER_WALLET_AVAILABLE",
      entryType: "CREDIT",
      amount: decimal("1"),
      referenceType: "TEST",
      referenceId: "invalid-ledger-reference",
      description: "Invalid canonical ledger entry",
      createdAt,
    };
    const invalidAsset = new LedgerEntry({ ...base, asset: "USDT" });
    const invalidAccount = new LedgerEntry({ ...base, account: "BANK" });
    const invalidDirection = new LedgerEntry({
      ...base,
      entryType: "SIDEWAYS",
    });

    await expect(invalidAsset.validate()).rejects.toMatchObject({
      errors: { asset: expect.anything() },
    });
    await expect(invalidAccount.validate()).rejects.toMatchObject({
      errors: { account: expect.anything() },
    });
    await expect(invalidDirection.validate()).rejects.toMatchObject({
      errors: { entryType: expect.anything() },
    });
  });

  it("accepts a valid order with Decimal128 prices", async () => {
    const order = new Order({
      _id: "order-1",
      userId: "user-1",
      type: "BUY",
      status: "PENDING",
      asset: "GOLD",
      amount: decimal("1.234567890123456789"),
      price: decimal("100.01"),
      totalPrice: decimal("123.469135802469134566"),
      idempotencyKey: "request-1",
      createdAt,
      updatedAt: createdAt,
    });

    await expect(order.validate()).resolves.toBeUndefined();
  });

  it("rejects an invalid order status", async () => {
    const order = new Order({
      _id: "order-2",
      userId: "user-1",
      type: "BUY",
      status: "DONE",
      asset: "GOLD",
      amount: decimal("1"),
      price: decimal("1"),
      totalPrice: decimal("1"),
      idempotencyKey: "request-2",
    });

    await expect(order.validate()).rejects.toMatchObject({
      errors: { status: expect.anything() },
    });
  });

  it("requires key fields and defaults an unresolved idempotency expiry to null", async () => {
    const record = new Idempotency({
      _id: "idempotency-1",
      userId: "user-1",
      key: "request-1",
      requestHash: "sha256-value",
      operationType: "BUY",
      status: "PROCESSING",
      createdAt,
      updatedAt: createdAt,
    });

    expect(record.expiresAt).toBeNull();
    await expect(record.validate()).resolves.toBeUndefined();
    await expect(new Idempotency({}).validate()).rejects.toMatchObject({
      errors: {
        _id: expect.anything(),
        userId: expect.anything(),
        key: expect.anything(),
        requestHash: expect.anything(),
        operationType: expect.anything(),
        status: expect.anything(),
      },
    });
  });

  it("rejects incomplete user, wallet, ledger, and order documents", async () => {
    await expect(
      new User({ _id: "user-required" }).validate(),
    ).rejects.toMatchObject({
      errors: { name: expect.anything() },
    });
    await expect(
      new Wallet({ _id: "wallet-required" }).validate(),
    ).rejects.toMatchObject({
      errors: {
        userId: expect.anything(),
        asset: expect.anything(),
      },
    });
    await expect(
      new LedgerEntry({ _id: "ledger-required" }).validate(),
    ).rejects.toMatchObject({
      errors: {
        transactionId: expect.anything(),
        userId: expect.anything(),
        amount: expect.anything(),
      },
    });
    await expect(
      new Order({ _id: "order-required" }).validate(),
    ).rejects.toMatchObject({
      errors: {
        userId: expect.anything(),
        type: expect.anything(),
        status: expect.anything(),
      },
    });
  });

  it("preserves Decimal128 precision in extended JSON serialization", () => {
    const exact = "123456789012345678901234567890.1234";
    const serialized = JSON.stringify(decimal(exact));

    expect(JSON.parse(serialized).$numberDecimal).toBe(exact);
  });
});
