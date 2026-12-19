import { Decimal128 } from "mongodb";
import {
  calculateBuyOrder,
  calculateSellOrder,
} from "../src/trading/order-math";
import { GOLD_PRICE_PER_GRAM } from "../src/trading/gold-price";
import {
  providerRequest,
  reserveEntries,
  releaseEntries,
  settlementEntries,
} from "../src/trading/trading.service";
import type { OrderDocument } from "../src/database/documents";

describe("GOLD order exact arithmetic", () => {
  it("calculates BUY IRR from requested grams at the shared fixed price", () => {
    expect(GOLD_PRICE_PER_GRAM).toBe("95000000");
    expect(calculateBuyOrder("0.01")).toEqual({
      goldAmount: "0.01",
      pricePerGram: "95000000",
      totalPriceIrr: "950000",
      roundingDustIrr: "0",
    });
  });

  it("calculates SELL proceeds with the same server-side fixed price", () => {
    expect(calculateSellOrder("0.01")).toEqual({
      goldAmount: "0.01",
      pricePerGram: "95000000",
      totalPriceIrr: "950000",
      roundingDustIrr: "0",
    });
  });

  it("calculates high precision SELL proceeds without floating point", () => {
    expect(calculateSellOrder("0.125")).toEqual({
      goldAmount: "0.125",
      pricePerGram: "95000000",
      totalPriceIrr: "11875000",
      roundingDustIrr: "0",
    });
  });

  it("builds provider retries from the order's persisted original price", () => {
    expect(
      providerRequest({
        type: "BUY",
        amount: Decimal128.fromString("0.01"),
        price: Decimal128.fromString("90000000"),
        totalPrice: Decimal128.fromString("900000"),
      }),
    ).toEqual({
      type: "BUY",
      amount: "0.01",
      price: "90000000",
      totalPrice: "900000",
    });
  });

  it("creates balanced BUY reservation, settlement and rejection entries", () => {
    const order: OrderDocument = {
      _id: "order-1",
      userId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
      type: "BUY",
      status: "PROCESSING",
      asset: "GOLD",
      amount: Decimal128.fromString("0.01"),
      price: Decimal128.fromString("95000000"),
      totalPrice: Decimal128.fromString("950000"),
      idempotencyKey: "buy-001",
      stateTransitions: [],
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };

    expect(reserveEntries(order)).toEqual([
      {
        userId: order.userId,
        asset: "IRR",
        account: "USER_WALLET_AVAILABLE",
        entryType: "DEBIT",
        amount: "950000",
      },
      {
        userId: order.userId,
        asset: "IRR",
        account: "USER_WALLET_RESERVED",
        entryType: "CREDIT",
        amount: "950000",
      },
    ]);
    expect(settlementEntries(order)).toEqual([
      expect.objectContaining({
        asset: "IRR",
        account: "USER_WALLET_RESERVED",
        entryType: "DEBIT",
        amount: "950000",
      }),
      expect.objectContaining({
        asset: "IRR",
        account: "EXTERNAL_PROVIDER",
        entryType: "CREDIT",
        amount: "950000",
      }),
      expect.objectContaining({
        asset: "GOLD",
        account: "EXTERNAL_PROVIDER",
        entryType: "DEBIT",
        amount: "0.01",
      }),
      expect.objectContaining({
        asset: "GOLD",
        account: "USER_WALLET_AVAILABLE",
        entryType: "CREDIT",
        amount: "0.01",
      }),
    ]);
    expect(releaseEntries(order)).toEqual([
      expect.objectContaining({
        asset: "IRR",
        account: "USER_WALLET_RESERVED",
        entryType: "DEBIT",
        amount: "950000",
      }),
      expect.objectContaining({
        asset: "IRR",
        account: "USER_WALLET_AVAILABLE",
        entryType: "CREDIT",
        amount: "950000",
      }),
    ]);
  });

  it("creates inverse balanced SELL reserve, settlement and rejection entries", () => {
    const order: OrderDocument = {
      _id: "order-2",
      userId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
      type: "SELL",
      status: "PROCESSING",
      asset: "GOLD",
      amount: Decimal128.fromString("0.01"),
      price: Decimal128.fromString("95000000"),
      totalPrice: Decimal128.fromString("950000"),
      idempotencyKey: "sell-001",
      stateTransitions: [],
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };

    expect(reserveEntries(order)).toEqual([
      expect.objectContaining({
        asset: "GOLD",
        account: "USER_WALLET_AVAILABLE",
        entryType: "DEBIT",
        amount: "0.01",
      }),
      expect.objectContaining({
        asset: "GOLD",
        account: "USER_WALLET_RESERVED",
        entryType: "CREDIT",
        amount: "0.01",
      }),
    ]);
    expect(settlementEntries(order)).toEqual([
      expect.objectContaining({
        asset: "GOLD",
        account: "USER_WALLET_RESERVED",
        entryType: "DEBIT",
        amount: "0.01",
      }),
      expect.objectContaining({
        asset: "GOLD",
        account: "EXTERNAL_PROVIDER",
        entryType: "CREDIT",
        amount: "0.01",
      }),
      expect.objectContaining({
        asset: "IRR",
        account: "EXTERNAL_PROVIDER",
        entryType: "DEBIT",
        amount: "950000",
      }),
      expect.objectContaining({
        asset: "IRR",
        account: "USER_WALLET_AVAILABLE",
        entryType: "CREDIT",
        amount: "950000",
      }),
    ]);
  });

  it.each(["0", "-1", "1e3", "01", "0.0000000000000000001"])(
    "rejects invalid BUY gold quantity: %s",
    (goldAmount) => expect(() => calculateBuyOrder(goldAmount)).toThrow(),
  );

  it.each(["0", "-1", "1e3", "01", "0.0000000000000000001"])(
    "rejects invalid SELL gold quantity: %s",
    (goldAmount) => expect(() => calculateSellOrder(goldAmount)).toThrow(),
  );
});
