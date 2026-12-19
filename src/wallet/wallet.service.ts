import { HttpException, Injectable, Logger } from "@nestjs/common";
import { ClientSession, Decimal128, Filter } from "mongodb";
import { MongoDatabase } from "../database/database.module";
import { LedgerService } from "../ledger/ledger.service";
import {
  Asset,
  Currency,
  LedgerAccount,
  LedgerEntryDocument,
  PhaseOneLedgerEntryDocument,
  PhaseOneWalletDocument,
  UserDocument,
  WalletDocument,
} from "../database/documents";
import {
  amount,
  decimal128ToUnits,
  hashRequest,
  toUnits,
} from "../common/money";
import { decimalToString, parseExactDecimal } from "../common/exact-decimal";
import { ApiError } from "../common/errors";
import { randomUUID } from "node:crypto";
import { IdempotencyService } from "../idempotency/idempotency.service";
import { AdjustmentInput } from "./dto/input/adjustment.input";
import { WalletBalancesOutput } from "./dto/output/wallet-balances.output";
import {
  WalletLedgerItemOutput,
  WalletLedgerPageOutput,
} from "./dto/output/wallet-ledger.output";

const ledgerQueryMaxTimeMs = 5_000;

type WalletRecord =
  | { kind: "canonical"; document: PhaseOneWalletDocument }
  | { kind: "legacy"; document: WalletDocument };

type WalletMovement = {
  account: LedgerAccount | "ADJUSTMENT_CLEARING";
  amount: string;
  side: "DEBIT" | "CREDIT";
};

@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    private readonly database: MongoDatabase,
    private readonly ledgerService: LedgerService,
    private readonly idempotency: IdempotencyService,
  ) {}

  async provisionCanonical(
    session: ClientSession,
    userId: string,
    asset: Asset,
    availableBalance: string,
  ): Promise<boolean> {
    if (asset === "IRR") {
      const legacyWallet = await this.database
        .collection<WalletDocument>("wallets")
        .findOne({ user_id: userId, currency: "IRR" }, { session });
      if (legacyWallet)
        throw new ApiError(
          "WALLET_SCHEMA_CONFLICT",
          409,
          "A legacy IRR wallet exists for this user; refusing to create a second wallet",
        );
    }

    const now = new Date();
    const result = await this.database
      .collection<PhaseOneWalletDocument>("wallets")
      .updateOne(
        { userId, asset },
        {
          $setOnInsert: {
            _id: randomUUID(),
            userId,
            asset,
            availableBalance: Decimal128.fromString(availableBalance),
            reservedBalance: Decimal128.fromString("0"),
            createdAt: now,
            updatedAt: now,
          },
        },
        { upsert: true, session },
      );
    return result.upsertedCount === 1;
  }

  async getProvisionedWallets(userId: string) {
    await this.requireUser(userId);
    const wallets = await this.database
      .collection<PhaseOneWalletDocument>("wallets")
      .find({ userId })
      .sort({ asset: 1 })
      .toArray();
    if (
      wallets.length !== 2 ||
      !wallets.some((wallet) => wallet.asset === "IRR") ||
      !wallets.some((wallet) => wallet.asset === "GOLD")
    )
      throw new ApiError("WALLET_PROVISIONING_INCOMPLETE", 500);
    return wallets.map((wallet) => this.toCanonicalOutput(wallet));
  }

  async getProvisionedWallet(userId: string, asset: Asset) {
    await this.requireUser(userId);
    const wallet = await this.database
      .collection<PhaseOneWalletDocument>("wallets")
      .findOne({ userId, asset });
    if (!wallet) throw new ApiError("WALLET_NOT_FOUND", 404);
    return this.toCanonicalOutput(wallet);
  }

  private async requireUser(userId: string) {
    const user = await this.database
      .collection<UserDocument>("users")
      .findOne({ _id: userId });
    if (!user) throw new ApiError("USER_NOT_FOUND", 404);
    return user;
  }

  private toCanonicalOutput(wallet: PhaseOneWalletDocument) {
    return {
      id: wallet._id,
      userId: wallet.userId,
      asset: wallet.asset,
      availableBalance: wallet.availableBalance.toString(),
      reservedBalance: wallet.reservedBalance.toString(),
      createdAt: wallet.createdAt,
      updatedAt: wallet.updatedAt,
    };
  }

  private async ensure(
    session: ClientSession,
    userId: string,
    currency: Currency,
  ): Promise<WalletRecord> {
    const wallets = this.database.collection<PhaseOneWalletDocument>("wallets");
    const [canonical, legacy] = await Promise.all([
      currency === "IRR"
        ? wallets.findOne<PhaseOneWalletDocument>(
            { userId, asset: "IRR" },
            { session },
          )
        : Promise.resolve(null),
      wallets.findOne<WalletDocument>(
        { user_id: userId, currency },
        { session },
      ),
    ]);

    if (canonical && legacy)
      throw new ApiError(
        "WALLET_IDENTITY_CONFLICT",
        409,
        "Multiple wallet records exist for this user and asset",
      );
    if (canonical) return { kind: "canonical", document: canonical };
    if (legacy) return { kind: "legacy", document: legacy };

    if (currency === "IRR") {
      await this.provisionCanonical(session, userId, "IRR", "0");
      const created = await wallets.findOne<PhaseOneWalletDocument>(
        { userId, asset: "IRR" },
        { session },
      );
      if (!created)
        throw new Error("Canonical wallet upsert completed without a wallet");
      return { kind: "canonical", document: created };
    }

    const now = new Date();
    await wallets.updateOne(
      { user_id: userId, currency },
      {
        $setOnInsert: {
          _id: randomUUID(),
          user_id: userId,
          currency,
          available_balance: Decimal128.fromString("0"),
          reserved_balance: Decimal128.fromString("0"),
          created_at: now,
          updated_at: now,
        },
      },
      { upsert: true, session },
    );
    const created = await wallets.findOne<WalletDocument>(
      { user_id: userId, currency },
      { session },
    );
    if (!created)
      throw new Error("Legacy wallet upsert completed without a wallet");
    return { kind: "legacy", document: created };
  }

  async get(userId: string): Promise<WalletBalancesOutput> {
    const wallets = await this.database
      .collection<PhaseOneWalletDocument>("wallets")
      .find({ userId, asset: { $in: ["IRR", "GOLD"] } })
      .toArray();
    const byAsset = new Map(wallets.map((wallet) => [wallet.asset, wallet]));
    return {
      userId,
      wallets: (["IRR", "GOLD"] as const).map((asset) => {
        const wallet = byAsset.get(asset);
        return {
          asset,
          availableBalance: wallet
            ? exactDecimalString(wallet.availableBalance)
            : "0",
          reservedBalance: wallet
            ? exactDecimalString(wallet.reservedBalance)
            : "0",
        };
      }),
    };
  }

  async reserve(input: {
    userId: string;
    currency: Currency;
    amount: string;
    referenceId: string;
    description: string;
  }) {
    await this.trackFinancialOperation(
      "wallet_reservation",
      null,
      () => movementIdempotencyKey(input),
      async () => {
        const value = amount(input.amount, input.currency);
        await this.runWalletIdempotently(
          "WALLET_RESERVATION",
          movementIdempotencyKey(input),
          input,
          async (session) => {
            const wallet = await this.ensure(
              session,
              input.userId,
              input.currency,
            );
            const availableKey =
              wallet.kind === "canonical"
                ? "availableBalance"
                : "available_balance";
            const reservedKey =
              wallet.kind === "canonical"
                ? "reservedBalance"
                : "reserved_balance";
            const availableBalance =
              wallet.kind === "canonical"
                ? wallet.document.availableBalance
                : wallet.document.available_balance;
            if (decimal128ToUnits(availableBalance) < toUnits(value))
              throw new ApiError("INSUFFICIENT_FUNDS", 422);
            const decimalValue = Decimal128.fromString(value);
            const updated = await this.database
              .collection<PhaseOneWalletDocument>("wallets")
              .updateOne(
                {
                  _id: wallet.document._id,
                  [availableKey]: { $gte: decimalValue },
                },
                {
                  $inc: {
                    [availableKey]: Decimal128.fromString(`-${value}`),
                    [reservedKey]: decimalValue,
                  },
                  $set: {
                    [wallet.kind === "canonical" ? "updatedAt" : "updated_at"]:
                      new Date(),
                  },
                },
                { session },
              );
            if (updated.matchedCount !== 1)
              throw new ApiError("INSUFFICIENT_FUNDS", 422);
            await this.recordWalletMovement(
              session,
              wallet,
              [
                {
                  account: "USER_WALLET_AVAILABLE",
                  amount: value,
                  side: "DEBIT",
                },
                {
                  account: "USER_WALLET_RESERVED",
                  amount: value,
                  side: "CREDIT",
                },
              ],
              {
                referenceType: "WALLET_RESERVATION",
                referenceId: input.referenceId,
                userId: input.userId,
                description: input.description,
              },
            );
            return { status: "SUCCEEDED" };
          },
        );
      },
    );
  }

  async release(input: {
    userId: string;
    currency: Currency;
    amount: string;
    referenceId: string;
    description: string;
  }) {
    await this.trackFinancialOperation(
      "wallet_release",
      null,
      () => movementIdempotencyKey(input),
      async () => {
        const value = amount(input.amount, input.currency);
        await this.runWalletIdempotently(
          "WALLET_RELEASE",
          movementIdempotencyKey(input),
          input,
          async (session) => {
            const wallet = await this.ensure(
              session,
              input.userId,
              input.currency,
            );
            const decimalValue = Decimal128.fromString(value);
            const reservedKey =
              wallet.kind === "canonical"
                ? "reservedBalance"
                : "reserved_balance";
            const availableKey =
              wallet.kind === "canonical"
                ? "availableBalance"
                : "available_balance";
            const updated = await this.database
              .collection<PhaseOneWalletDocument>("wallets")
              .updateOne(
                {
                  _id: wallet.document._id,
                  [reservedKey]: { $gte: decimalValue },
                },
                {
                  $inc: {
                    [reservedKey]: Decimal128.fromString(`-${value}`),
                    [availableKey]: decimalValue,
                  },
                  $set: {
                    [wallet.kind === "canonical" ? "updatedAt" : "updated_at"]:
                      new Date(),
                  },
                },
                { session },
              );
            if (updated.matchedCount !== 1)
              throw new ApiError("INSUFFICIENT_RESERVED_FUNDS", 422);
            await this.recordWalletMovement(
              session,
              wallet,
              [
                {
                  account: "USER_WALLET_RESERVED",
                  amount: value,
                  side: "DEBIT",
                },
                {
                  account: "USER_WALLET_AVAILABLE",
                  amount: value,
                  side: "CREDIT",
                },
              ],
              {
                referenceType: "WALLET_RELEASE",
                referenceId: input.referenceId,
                userId: input.userId,
                description: input.description,
              },
            );
            return { status: "SUCCEEDED" };
          },
        );
      },
    );
  }

  private async runWalletIdempotently<T>(
    scope: string,
    key: string | undefined,
    request: unknown,
    operation: (session: ClientSession) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await this.idempotency.run(scope, key, request, operation);
      } catch (error) {
        if (!isWalletIdentityDuplicate(error) || attempt === 2) throw error;
      }
    }
    throw new Error("Wallet operation did not complete");
  }

  private async recordWalletMovement(
    session: ClientSession,
    wallet: WalletRecord,
    entries: WalletMovement[],
    input: {
      referenceType: string;
      referenceId: string;
      userId: string;
      description: string;
      createdByType?: "SYSTEM" | "MANAGER";
      createdById?: string | null;
    },
  ) {
    if (wallet.kind === "canonical") {
      const canonicalEntries = entries.map((entry) => {
        if (entry.account === "ADJUSTMENT_CLEARING")
          throw new Error(
            "Canonical wallet movements cannot use the legacy clearing account",
          );
        return {
          userId: input.userId,
          asset: wallet.document.asset,
          account: entry.account,
          entryType: entry.side,
          amount: entry.amount,
        };
      });
      return this.ledgerService.recordTransaction(session, {
        referenceType: input.referenceType,
        referenceId: input.referenceId,
        description: input.description,
        createdByType: input.createdByType,
        createdById: input.createdById,
        entries: canonicalEntries,
      });
    }

    return this.ledgerService.record(session, {
      ...input,
      entries: entries.map((entry) => ({
        account: entry.account,
        userId: input.userId,
        amount: entry.amount,
        currency: wallet.document.currency,
        side: entry.side,
      })),
    });
  }

  adjustment(
    dto: AdjustmentInput,
    key?: string,
    managerId?: string,
    requestId?: string,
  ) {
    return this.trackFinancialOperation(
      "wallet_adjustment",
      requestId ?? null,
      (result) => result.adjustmentId,
      () =>
        this.runWalletIdempotently(
          "POST:/internal/adjustments",
          key,
          dto,
          async (session) => {
            const value = amount(dto.amount, dto.currency);
            const adjustmentId = randomUUID();
            const wallet = await this.ensure(session, dto.userId, dto.currency);
            const availableKey =
              wallet.kind === "canonical"
                ? "availableBalance"
                : "available_balance";
            const updatedAtKey =
              wallet.kind === "canonical" ? "updatedAt" : "updated_at";
            const updated = await this.database
              .collection<PhaseOneWalletDocument>("wallets")
              .updateOne(
                { _id: wallet.document._id },
                {
                  $inc: { [availableKey]: Decimal128.fromString(value) },
                  $set: { [updatedAtKey]: new Date() },
                },
                { session },
              );
            if (updated.matchedCount !== 1)
              throw new Error("Wallet changed before adjustment was applied");
            await this.recordWalletMovement(
              session,
              wallet,
              [
                {
                  account:
                    wallet.kind === "canonical"
                      ? "SYSTEM_CLEARING"
                      : "ADJUSTMENT_CLEARING",
                  amount: value,
                  side: "DEBIT",
                },
                {
                  account: "USER_WALLET_AVAILABLE",
                  amount: value,
                  side: "CREDIT",
                },
              ],
              {
                referenceType: "ADJUSTMENT",
                referenceId: adjustmentId,
                userId: dto.userId,
                createdByType: managerId ? "MANAGER" : "SYSTEM",
                createdById: managerId ?? null,
                description: dto.reason,
              },
            );
            return {
              adjustmentId,
              status: "SUCCEEDED",
              userId: dto.userId,
              currency: dto.currency,
              amount: value,
            };
          },
        ),
    );
  }

  private async trackFinancialOperation<T>(
    operation: string,
    requestId: string | null,
    transactionReference: (result: T) => string | null,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      const result = await work();
      this.logger.log(
        JSON.stringify({
          event: "financial_operation_completed",
          operation,
          outcome: "succeeded",
          requestId,
          transactionReference: transactionReference(result),
        }),
      );
      return result;
    } catch (error) {
      const status = error instanceof HttpException ? error.getStatus() : 500;
      this.logger[status >= 500 ? "error" : "warn"](
        JSON.stringify({
          event: "financial_operation_completed",
          operation,
          outcome: "failed",
          requestId,
          transactionReference: null,
          status,
          code: safeErrorCode(error),
        }),
      );
      throw error;
    }
  }

  async ledger(
    userId: string,
    cursor?: string,
    limit = 50,
  ): Promise<WalletLedgerPageOutput> {
    const size = Math.min(Math.max(limit, 1), 100);
    try {
      const after = await this.resolveLedgerCursor(userId, cursor);
      if (cursor && !after) return { items: [], nextCursor: null };

      const legacyFilter: Filter<LedgerEntryDocument> = {
        related_user_id: userId,
      };
      const canonicalFilter: Filter<PhaseOneLedgerEntryDocument> = {
        userId,
      };
      if (after) {
        legacyFilter.$or = [
          { created_at: { $lt: after.createdAt } },
          {
            created_at: after.createdAt,
            _id: { $lt: after.id },
          },
        ];
        canonicalFilter.$or = [
          { createdAt: { $lt: after.createdAt } },
          {
            createdAt: after.createdAt,
            _id: { $lt: after.id },
          },
        ];
      }

      const [legacyRows, canonicalRows] = await Promise.all([
        this.database
          .collection<LedgerEntryDocument>("ledger_entries")
          .find(legacyFilter, { maxTimeMS: ledgerQueryMaxTimeMs })
          .sort({ created_at: -1, _id: -1 })
          .limit(size + 1)
          .toArray(),
        this.database
          .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
          .find(canonicalFilter, { maxTimeMS: ledgerQueryMaxTimeMs })
          .sort({ createdAt: -1, _id: -1 })
          .limit(size + 1)
          .toArray(),
      ]);

      const merged = deduplicateLedgerItems(
        legacyRows.map(normalizeLegacyLedgerEntry),
        canonicalRows.map(normalizeCanonicalLedgerEntry),
      ).sort(compareLedgerItems);
      const hasMore = merged.length > size;
      const items = merged.slice(0, size);
      const last = items.at(-1);
      return {
        items,
        nextCursor: hasMore && last ? encodeLedgerCursor(last) : null,
      };
    } catch (error) {
      if (isMongoQueryTimeout(error))
        throw new ApiError(
          "LEDGER_QUERY_TIMEOUT",
          503,
          "Ledger query exceeded its execution time limit",
        );
      throw error;
    }
  }

  private async resolveLedgerCursor(
    userId: string,
    cursor?: string,
  ): Promise<LedgerCursor | null> {
    if (!cursor) return null;
    if (cursor.startsWith("v1.")) return decodeLedgerCursor(cursor);

    const [legacy, canonical] = await Promise.all([
      this.database
        .collection<LedgerEntryDocument>("ledger_entries")
        .findOne(
          { _id: cursor, related_user_id: userId },
          { maxTimeMS: ledgerQueryMaxTimeMs },
        ),
      this.database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .findOne({ _id: cursor, userId }, { maxTimeMS: ledgerQueryMaxTimeMs }),
    ]);
    const legacyRow = legacy
      ? {
          id: legacy._id,
          createdAt: legacy.created_at,
        }
      : null;
    const canonicalRow = canonical
      ? {
          id: canonical._id,
          createdAt: canonical.createdAt,
        }
      : null;
    if (!legacyRow) return canonicalRow;
    if (!canonicalRow) return legacyRow;
    return compareLedgerCursors(legacyRow, canonicalRow) >= 0
      ? legacyRow
      : canonicalRow;
  }

  private toOutput(wallet: WalletDocument) {
    return {
      id: wallet._id,
      userId: wallet.user_id,
      currency: wallet.currency,
      availableBalance: wallet.available_balance.toString(),
      reservedBalance: wallet.reserved_balance.toString(),
      createdAt: wallet.created_at,
      updatedAt: wallet.updated_at,
    };
  }
}

function exactDecimalString(value: Decimal128): string {
  return decimalToString(parseExactDecimal(value.toString()));
}

function isWalletIdentityDuplicate(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error))
    return false;
  if (error.code !== 11000) return false;
  const message = "message" in error && typeof error.message === "string"
    ? error.message
    : "";
  if (
    message.includes("wallet_user_asset_unique") ||
    message.includes("wallet_user_asset_unique_legacy")
  )
    return true;
  if (!("keyPattern" in error) || typeof error.keyPattern !== "object")
    return false;
  const keys = error.keyPattern as Record<string, unknown>;
  return (
    (keys.userId === 1 && keys.asset === 1) ||
    (keys.user_id === 1 && keys.currency === 1)
  );
}

type LedgerCursor = { createdAt: Date; id: string };

function normalizeLegacyLedgerEntry(
  entry: LedgerEntryDocument,
): WalletLedgerItemOutput {
  return {
    id: entry._id,
    transactionId: entry.transaction_id,
    accountCode: entry.account_code,
    referenceType: entry.reference_type,
    referenceId: entry.reference_id,
    amount: exactDecimalString(entry.amount),
    currency: entry.currency,
    entryType: entry.entry_type,
    createdAt: entry.created_at,
    description: entry.description,
  };
}

function normalizeCanonicalLedgerEntry(
  entry: PhaseOneLedgerEntryDocument,
): WalletLedgerItemOutput {
  return {
    id: entry._id,
    transactionId: entry.transactionId,
    accountCode: entry.account,
    referenceType: entry.referenceType,
    referenceId: entry.referenceId,
    amount: exactDecimalString(entry.amount),
    currency: entry.asset,
    entryType: entry.entryType,
    createdAt: entry.createdAt,
    description: entry.description,
  };
}

function compareLedgerItems(
  left: WalletLedgerItemOutput,
  right: WalletLedgerItemOutput,
): number {
  return compareLedgerCursors(left, right);
}

function compareLedgerCursors(left: LedgerCursor, right: LedgerCursor): number {
  const dateDifference = right.createdAt.getTime() - left.createdAt.getTime();
  if (dateDifference !== 0) return dateDifference;
  return left.id === right.id ? 0 : left.id > right.id ? -1 : 1;
}

function deduplicateLedgerItems(
  legacyItems: WalletLedgerItemOutput[],
  canonicalItems: WalletLedgerItemOutput[],
): WalletLedgerItemOutput[] {
  const legacyIdentities = new Set(legacyItems.map(ledgerEntryIdentity));
  return [
    ...legacyItems,
    ...canonicalItems.filter(
      (item) => !legacyIdentities.has(ledgerEntryIdentity(item)),
    ),
  ];
}

function ledgerEntryIdentity(item: WalletLedgerItemOutput): string {
  return JSON.stringify([
    item.transactionId,
    item.accountCode,
    item.referenceType,
    item.referenceId,
    item.amount,
    item.currency,
    item.entryType,
    item.createdAt.toISOString(),
  ]);
}

function encodeLedgerCursor(item: WalletLedgerItemOutput): string {
  const payload = JSON.stringify({
    createdAt: item.createdAt.toISOString(),
    id: item.id,
  });
  return `v1.${Buffer.from(payload).toString("base64url")}`;
}

function decodeLedgerCursor(cursor: string): LedgerCursor {
  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(cursor.slice(3), "base64url").toString("utf8"),
    );
    if (
      typeof decoded !== "object" ||
      decoded === null ||
      !("createdAt" in decoded) ||
      typeof decoded.createdAt !== "string" ||
      !("id" in decoded) ||
      typeof decoded.id !== "string" ||
      decoded.id.length === 0
    )
      throw new Error("Invalid cursor payload");
    const createdAt = new Date(decoded.createdAt);
    if (!Number.isFinite(createdAt.getTime())) throw new Error("Invalid date");
    return { createdAt, id: decoded.id };
  } catch {
    throw new ApiError("INVALID_LEDGER_CURSOR", 400);
  }
}

function isMongoQueryTimeout(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && error.code === 50) return true;
  if ("codeName" in error && error.codeName === "MaxTimeMSExpired") return true;
  return "name" in error && error.name === "MongoOperationTimeoutError";
}

function movementIdempotencyKey(input: {
  userId: string;
  currency: Currency;
  referenceId: string;
}) {
  return hashRequest({
    userId: input.userId,
    currency: input.currency,
    referenceId: input.referenceId,
  });
}

function safeErrorCode(error: unknown): string {
  if (!(error instanceof HttpException)) return "INTERNAL_ERROR";
  const response = error.getResponse();
  if (
    typeof response !== "object" ||
    response === null ||
    !("code" in response)
  )
    return "HTTP_ERROR";
  const code = response.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,80}$/.test(code)
    ? code
    : "HTTP_ERROR";
}
