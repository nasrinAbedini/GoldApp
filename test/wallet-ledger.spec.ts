import { Decimal128 } from "mongodb";
import {
  LedgerEntryDocument,
  PhaseOneLedgerEntryDocument,
} from "../src/database/documents";
import { WalletService } from "../src/wallet/wallet.service";

describe("WalletService.ledger", () => {
  const userId = "11111111-1111-4111-8111-111111111111";
  let legacyRows: LedgerEntryDocument[];
  let canonicalRows: PhaseOneLedgerEntryDocument[];
  let service: WalletService;
  let queryOptions: Array<Record<string, unknown>>;
  let timeoutLegacy = false;

  beforeEach(() => {
    legacyRows = [];
    canonicalRows = [];
    queryOptions = [];
    timeoutLegacy = false;

    const collection = {
      find: jest.fn((filter: Record<string, unknown>, options = {}) => {
        queryOptions.push(options);
        const canonical = "userId" in filter;
        const rows = canonical ? canonicalRows : legacyRows;
        const createdAtField = canonical ? "createdAt" : "created_at";
        const afterCondition = filter.$or as
          | Array<Record<string, Record<string, unknown>>>
          | undefined;
        const after = afterCondition?.[0]?.[createdAtField]?.$lt as
          | Date
          | undefined;
        const afterId = afterCondition?.[1]?._id?.$lt as string | undefined;
        const matching = rows
          .filter((row) => {
            const createdAt = row[createdAtField] as Date;
            if (!after) return true;
            return (
              createdAt < after ||
              (createdAt.getTime() === after.getTime() &&
                row._id < (afterId ?? ""))
            );
          })
          .sort((left, right) => {
            const leftDate = (left[createdAtField] as Date).getTime();
            const rightDate = (right[createdAtField] as Date).getTime();
            return rightDate - leftDate || right._id.localeCompare(left._id);
          });
        return {
          sort: jest.fn().mockReturnThis(),
          limit: jest.fn((limit: number) => ({
            toArray: jest.fn(async () => {
              if (!canonical && timeoutLegacy) {
                const error = new Error("private Mongo failure") as Error & {
                  code: number;
                };
                error.code = 50;
                throw error;
              }
              return matching.slice(0, limit);
            }),
          })),
        };
      }),
      findOne: jest.fn(),
    };
    const database = {
      collection: jest.fn(() => collection),
    };
    service = new WalletService(
      database as never,
      {} as never,
      {} as never,
    );
  });

  function legacy(
    id: string,
    createdAt: string,
    overrides: Partial<LedgerEntryDocument> = {},
  ): LedgerEntryDocument {
    return {
      _id: id,
      transaction_id: `legacy-tx-${id}`,
      account_code: "USER_WALLET_AVAILABLE",
      related_user_id: userId,
      reference_type: "ADJUSTMENT",
      reference_id: `legacy-ref-${id}`,
      amount: Decimal128.fromString("10.00"),
      currency: "IRR",
      entry_type: "CREDIT",
      created_by_type: "SYSTEM",
      created_by_id: null,
      created_at: new Date(createdAt),
      description: "legacy ledger",
      ...overrides,
    };
  }

  function canonical(
    id: string,
    createdAt: string,
    overrides: Partial<PhaseOneLedgerEntryDocument> = {},
  ): PhaseOneLedgerEntryDocument {
    return {
      _id: id,
      transactionId: `canonical-tx-${id}`,
      userId,
      asset: "GOLD",
      account: "USER_WALLET_AVAILABLE",
      entryType: "CREDIT",
      amount: Decimal128.fromString("0.0100"),
      referenceType: "ORDER_SETTLEMENT",
      referenceId: `canonical-ref-${id}`,
      description: "canonical ledger",
      createdAt: new Date(createdAt),
      ...overrides,
    };
  }

  it("returns legacy history with exact decimal strings", async () => {
    legacyRows = [
      legacy("legacy-entry-1", "2026-01-03T00:00:00.000Z", {
        amount: Decimal128.fromString("0.0000000000000000000000000000000001"),
      }),
    ];

    await expect(service.ledger(userId)).resolves.toMatchObject({
      items: [
        {
          id: "legacy-entry-1",
          transactionId: "legacy-tx-legacy-entry-1",
          accountCode: "USER_WALLET_AVAILABLE",
          referenceType: "ADJUSTMENT",
          referenceId: "legacy-ref-legacy-entry-1",
          amount: "0.0000000000000000000000000000000001",
          currency: "IRR",
          entryType: "CREDIT",
        },
      ],
      nextCursor: null,
    });
  });

  it("returns canonical ledger history normalized to the legacy response shape", async () => {
    canonicalRows = [canonical("canonical-entry-1", "2026-01-03T00:00:00Z")];

    await expect(service.ledger(userId)).resolves.toMatchObject({
      items: [
        {
          id: "canonical-entry-1",
          transactionId: "canonical-tx-canonical-entry-1",
          accountCode: "USER_WALLET_AVAILABLE",
          referenceType: "ORDER_SETTLEMENT",
          referenceId: "canonical-ref-canonical-entry-1",
          amount: "0.01",
          currency: "GOLD",
          entryType: "CREDIT",
        },
      ],
    });
  });

  it("merges mixed entries in createdAt DESC and _id DESC order", async () => {
    legacyRows = [legacy("legacy-entry", "2026-01-02T00:00:00Z")];
    canonicalRows = [canonical("canonical-entry", "2026-01-03T00:00:00Z")];

    const result = await service.ledger(userId);

    expect(result.items.map((item) => item.id)).toEqual([
      "canonical-entry",
      "legacy-entry",
    ]);
  });

  it("paginates across schemas using the merged order and does not repeat rows", async () => {
    legacyRows = [
      legacy("legacy-3", "2026-01-03T00:00:00Z"),
      legacy("legacy-1", "2026-01-01T00:00:00Z"),
    ];
    canonicalRows = [
      canonical("canonical-2", "2026-01-02T00:00:00Z"),
      canonical("canonical-0", "2025-12-31T00:00:00Z"),
    ];

    const first = await service.ledger(userId, undefined, 2);
    const second = await service.ledger(userId, first.nextCursor ?? undefined, 2);

    expect(first.items.map((item) => item.id)).toEqual([
      "legacy-3",
      "canonical-2",
    ]);
    expect(first.nextCursor).toMatch(/^v1\./);
    expect(second.items.map((item) => item.id)).toEqual([
      "legacy-1",
      "canonical-0",
    ]);
    expect(second.nextCursor).toBeNull();
    expect(
      new Set([...first.items, ...second.items].map((item) => item.id)).size,
    ).toBe(4);
  });

  it("deduplicates equivalent business ledger legs found in both schemas", async () => {
    const createdAt = "2026-01-03T00:00:00.000Z";
    legacyRows = [
      legacy("legacy-id", createdAt, {
        transaction_id: "same-transaction",
        reference_type: "ORDER_SETTLEMENT",
        reference_id: "same-reference",
        amount: Decimal128.fromString("0.01"),
      }),
    ];
    canonicalRows = [
      canonical("canonical-id", createdAt, {
        transactionId: "same-transaction",
        asset: "IRR",
        referenceType: "ORDER_SETTLEMENT",
        referenceId: "same-reference",
        amount: Decimal128.fromString("0.010"),
      }),
    ];

    const result = await service.ledger(userId);

    expect(result.items).toHaveLength(1);
  });

  it("applies maxTimeMS and returns a safe service error on Mongo query timeout", async () => {
    timeoutLegacy = true;

    await expect(service.ledger(userId)).rejects.toMatchObject({
      response: {
        code: "LEDGER_QUERY_TIMEOUT",
        message: "Ledger query exceeded its execution time limit",
      },
      status: 503,
    });
    expect(queryOptions).toEqual([
      { maxTimeMS: 5_000 },
      { maxTimeMS: 5_000 },
    ]);
  });
});
