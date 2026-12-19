import { Decimal128 } from "mongodb";
import {
  addDecimals,
  compareDecimals,
  decimalToString,
  parseExactDecimal,
} from "../src/common/exact-decimal";
import { MongoDatabase } from "../src/database/database.module";
import {
  PhaseOneWalletDocument,
  WalletDocument,
} from "../src/database/documents";
import { IdempotencyService } from "../src/idempotency/idempotency.service";
import { LedgerService } from "../src/ledger/ledger.service";
import { WalletService } from "../src/wallet/wallet.service";

const userId = "11111111-1111-4111-8111-111111111111";

type WalletRow = Partial<PhaseOneWalletDocument & WalletDocument> &
  Record<string, unknown>;

function makeService(options: { duplicateOnCanonicalUpsert?: boolean } = {}) {
  const rows: WalletRow[] = [];
  let duplicateOnCanonicalUpsert = options.duplicateOnCanonicalUpsert ?? false;
  const ledgerTransactions: Record<string, unknown>[] = [];
  const legacyTransactions: Record<string, unknown>[] = [];

  const matches = (row: WalletRow, filter: Record<string, unknown>) =>
    Object.entries(filter).every(([key, value]) => {
      if (
        typeof value === "object" &&
        value !== null &&
        "$gte" in value &&
        row[key] instanceof Decimal128
      )
        return (
          compareDecimals(
            parseExactDecimal(row[key].toString()),
            parseExactDecimal(String(value.$gte)),
          ) >= 0
        );
      return row[key] === value;
    });
  const wallets = {
    findOne: jest.fn(async (filter: Record<string, unknown>) => {
      return rows.find((row) => matches(row, filter)) ?? null;
    }),
    updateOne: jest.fn(
      async (
        filter: Record<string, unknown>,
        update: Record<string, Record<string, unknown>>,
        options?: { upsert?: boolean },
      ) => {
        let row = rows.find((candidate) => matches(candidate, filter));
        const canonical = "userId" in filter && "asset" in filter;
        if (
          canonical &&
          row &&
          options?.upsert &&
          duplicateOnCanonicalUpsert
        ) {
          duplicateOnCanonicalUpsert = false;
          const duplicate = Object.assign(
            new Error("wallet_user_asset_unique duplicate key"),
            {
              code: 11000,
              keyPattern: { userId: 1, asset: 1 },
            },
          );
          throw duplicate;
        }
        if (!row && options?.upsert) {
          row = {
            ...filter,
            ...update.$setOnInsert,
          };
          rows.push(row);
          return { matchedCount: 0, upsertedCount: 1 };
        }
        if (!row) return { matchedCount: 0, upsertedCount: 0 };

        for (const [key, increment] of Object.entries(update.$inc ?? {})) {
          row[key] = Decimal128.fromString(
            decimalToString(
              addDecimals(
                parseExactDecimal(String(row[key])),
                parseExactDecimal(String(increment)),
              ),
            ),
          );
        }
        Object.assign(row, update.$set);
        return { matchedCount: 1, upsertedCount: 0 };
      },
    ),
  };
  const database = {
    collection: () => wallets,
  } as unknown as MongoDatabase;
  const ledger = {
    recordTransaction: jest.fn(async (_session, input) => {
      ledgerTransactions.push(input);
      return "canonical-ledger-transaction";
    }),
    record: jest.fn(async (_session, input) => {
      legacyTransactions.push(input);
      return "legacy-ledger-transaction";
    }),
  } as unknown as LedgerService;
  const idempotency = {
    run: jest.fn(
      async (_scope, _key, _request, operation) =>
        operation({ inTransaction: () => true }),
    ),
  } as unknown as IdempotencyService;

  return {
    service: new WalletService(database, ledger, idempotency),
    rows,
    wallets,
    ledgerTransactions,
    legacyTransactions,
  };
}

describe("WalletService.adjustment wallet identity", () => {
  it("updates the existing canonical IRR wallet without inserting another", async () => {
    const state = makeService();
    state.rows.push({
      _id: "existing-irr-wallet",
      userId,
      asset: "IRR",
      availableBalance: Decimal128.fromString("250"),
      reservedBalance: Decimal128.fromString("3"),
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await state.service.adjustment(
      { userId, currency: "IRR", amount: "100", reason: "top up" },
      "adjust-1",
    );

    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].availableBalance?.toString()).toBe("350");
    expect(state.rows[0].reservedBalance?.toString()).toBe("3");
    expect(state.ledgerTransactions).toHaveLength(1);
    expect(state.ledgerTransactions[0]).toMatchObject({
      referenceType: "ADJUSTMENT",
      entries: [
        {
          account: "SYSTEM_CLEARING",
          asset: "IRR",
          entryType: "DEBIT",
          amount: "100",
        },
        {
          account: "USER_WALLET_AVAILABLE",
          asset: "IRR",
          entryType: "CREDIT",
          amount: "100",
        },
      ],
    });
  });

  it("accumulates repeated adjustments on the same wallet", async () => {
    const state = makeService();

    await state.service.adjustment(
      { userId, currency: "IRR", amount: "10", reason: "first" },
      "adjust-2",
    );
    await state.service.adjustment(
      { userId, currency: "IRR", amount: "15", reason: "second" },
      "adjust-3",
    );

    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].availableBalance?.toString()).toBe("25");
    expect(state.ledgerTransactions).toHaveLength(2);
  });

  it("retries a concurrent unique-index collision and creates only one IRR wallet", async () => {
    const state = makeService({ duplicateOnCanonicalUpsert: true });

    await Promise.all([
      state.service.adjustment(
        { userId, currency: "IRR", amount: "10", reason: "first" },
        "concurrent-1",
      ),
      state.service.adjustment(
        { userId, currency: "IRR", amount: "20", reason: "second" },
        "concurrent-2",
      ),
    ]);

    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].availableBalance?.toString()).toBe("30");
    expect(state.ledgerTransactions).toHaveLength(2);
  });

  it("keeps GOLD and IRR wallets separate", async () => {
    const state = makeService();
    state.rows.push({
      _id: "gold-wallet",
      userId,
      asset: "GOLD",
      availableBalance: Decimal128.fromString("0.5"),
      reservedBalance: Decimal128.fromString("0"),
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await state.service.adjustment(
      { userId, currency: "IRR", amount: "90", reason: "IRR adjustment" },
      "adjust-4",
    );

    expect(state.rows).toHaveLength(2);
    expect(
      state.rows.find((row) => row.asset === "GOLD")?.availableBalance?.toString(),
    ).toBe("0.5");
    expect(
      state.rows.find((row) => row.asset === "IRR")?.availableBalance?.toString(),
    ).toBe("90");
  });

  it("keeps canonical reserve and release balances aligned with ledger entries", async () => {
    const state = makeService();
    state.rows.push({
      _id: "existing-irr-wallet",
      userId,
      asset: "IRR",
      availableBalance: Decimal128.fromString("50"),
      reservedBalance: Decimal128.fromString("0"),
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    await state.service.reserve({
      userId,
      currency: "IRR",
      amount: "10",
      referenceId: "reserve-1",
      description: "reserve funds",
    });
    await state.service.release({
      userId,
      currency: "IRR",
      amount: "4",
      referenceId: "release-1",
      description: "release funds",
    });

    expect(state.rows[0].availableBalance?.toString()).toBe("44");
    expect(state.rows[0].reservedBalance?.toString()).toBe("6");
    expect(state.ledgerTransactions).toHaveLength(2);
    expect(state.ledgerTransactions[0]).toMatchObject({
      referenceType: "WALLET_RESERVATION",
      entries: [
        { account: "USER_WALLET_AVAILABLE", entryType: "DEBIT", amount: "10" },
        { account: "USER_WALLET_RESERVED", entryType: "CREDIT", amount: "10" },
      ],
    });
    expect(state.ledgerTransactions[1]).toMatchObject({
      referenceType: "WALLET_RELEASE",
      entries: [
        { account: "USER_WALLET_RESERVED", entryType: "DEBIT", amount: "4" },
        { account: "USER_WALLET_AVAILABLE", entryType: "CREDIT", amount: "4" },
      ],
    });
  });

  it("updates a lone legacy wallet rather than creating a canonical duplicate", async () => {
    const state = makeService();
    state.rows.push({
      _id: "legacy-irr-wallet",
      user_id: userId,
      currency: "IRR",
      available_balance: Decimal128.fromString("40"),
      reserved_balance: Decimal128.fromString("0"),
      created_at: new Date(),
      updated_at: new Date(),
    });

    await state.service.adjustment(
      { userId, currency: "IRR", amount: "2", reason: "legacy update" },
      "adjust-5",
    );

    expect(state.rows).toHaveLength(1);
    expect(state.rows[0].available_balance?.toString()).toBe("42");
    expect(state.legacyTransactions).toHaveLength(1);
    expect(state.ledgerTransactions).toHaveLength(0);
  });

  it("rejects an already duplicated legacy/canonical wallet identity", async () => {
    const state = makeService();
    state.rows.push(
      {
        _id: "canonical-irr-wallet",
        userId,
        asset: "IRR",
        availableBalance: Decimal128.fromString("1"),
        reservedBalance: Decimal128.fromString("0"),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        _id: "legacy-irr-wallet",
        user_id: userId,
        currency: "IRR",
        available_balance: Decimal128.fromString("2"),
        reserved_balance: Decimal128.fromString("0"),
        created_at: new Date(),
        updated_at: new Date(),
      },
    );

    await expect(
      state.service.adjustment(
        { userId, currency: "IRR", amount: "1", reason: "ambiguous" },
        "adjust-6",
      ),
    ).rejects.toMatchObject({
      response: { code: "WALLET_IDENTITY_CONFLICT" },
    });
    expect(state.rows).toHaveLength(2);
    expect(state.ledgerTransactions).toHaveLength(0);
    expect(state.legacyTransactions).toHaveLength(0);
  });

  it("prevents seed provisioning from adding canonical IRR beside a legacy wallet", async () => {
    const state = makeService();
    state.rows.push({
      _id: "legacy-irr-wallet",
      user_id: userId,
      currency: "IRR",
      available_balance: Decimal128.fromString("2"),
      reserved_balance: Decimal128.fromString("0"),
      created_at: new Date(),
      updated_at: new Date(),
    });

    await expect(
      state.service.provisionCanonical(
        { inTransaction: () => true } as never,
        userId,
        "IRR",
        "10",
      ),
    ).rejects.toMatchObject({
      response: { code: "WALLET_SCHEMA_CONFLICT" },
    });
    expect(state.rows).toHaveLength(1);
  });
});
