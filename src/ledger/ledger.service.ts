import { Injectable } from "@nestjs/common";
import { ClientSession, Decimal128 } from "mongodb";
import { randomUUID } from "node:crypto";
import { ApiError } from "../common/errors";
import { MongoDatabase } from "../database/database.module";
import {
  Asset,
  LedgerAccount,
  LedgerEntryDocument,
  PhaseOneLedgerEntryDocument,
  UserDocument,
} from "../database/documents";
import { toUnits } from "../common/money";

const assets = ["IRR", "GOLD"] as const;
const accounts = [
  "USER_WALLET_AVAILABLE",
  "USER_WALLET_RESERVED",
  "EXTERNAL_PROVIDER",
  "SYSTEM_CLEARING",
] as const;
const decimalPattern = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;
const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type CanonicalLedgerEntryInput = {
  userId: string;
  asset: Asset;
  account: LedgerAccount;
  entryType: "DEBIT" | "CREDIT";
  amount: string;
};

export type CanonicalLedgerTransactionInput = {
  entries: CanonicalLedgerEntryInput[];
  referenceType: string;
  referenceId: string;
  description: string;
  createdByType?: "SYSTEM" | "MANAGER";
  createdById?: string | null;
};

export type Entry = {
  account: string;
  userId?: string | null;
  amount: string;
  currency: string;
  side: "DEBIT" | "CREDIT";
};

@Injectable()
export class LedgerService {
  constructor(private readonly database: MongoDatabase) {}

  async recordOpeningBalance(
    session: ClientSession,
    input: {
      userId: string;
      asset: Asset;
      amount: string;
      referenceId: string;
      description: string;
    },
  ) {
    const decimalAmount = parsePositiveDecimal(input.amount, true);
    if (decimalAmount.isZero) return null;
    return this.recordTransaction(session, {
      referenceType: "OPENING_BALANCE",
      referenceId: input.referenceId,
      description: input.description,
      entries: [
        {
          userId: input.userId,
          asset: input.asset,
          account: "SYSTEM_CLEARING",
          entryType: "DEBIT",
          amount: input.amount,
        },
        {
          userId: input.userId,
          asset: input.asset,
          account: "USER_WALLET_AVAILABLE",
          entryType: "CREDIT",
          amount: input.amount,
        },
      ],
    });
  }

  async recordTransaction(
    session: ClientSession,
    input: CanonicalLedgerTransactionInput,
  ): Promise<string> {
    if (!session.inTransaction())
      throw new ApiError("LEDGER_TRANSACTION_REQUIRED", 400);
    if (
      input == null ||
      !Array.isArray(input.entries) ||
      input.entries.length < 2
    )
      throw new ApiError("INVALID_LEDGER_ENTRIES", 400);
    const referenceType = nonEmpty(input.referenceType, "referenceType");
    const referenceId = nonEmpty(input.referenceId, "referenceId");
    const description = nonEmpty(input.description, "description");

    const parsedEntries = input.entries.map((entry, index) => {
      const position = `entries[${index}]`;
      if (entry == null || typeof entry !== "object")
        throw new ApiError("INVALID_LEDGER_ENTRY", 400);
      if (typeof entry?.userId !== "string" || !uuidPattern.test(entry.userId))
        throw new ApiError(
          "INVALID_LEDGER_USER",
          400,
          `${position}.userId is invalid`,
        );
      if (!(assets as readonly string[]).includes(entry.asset))
        throw new ApiError(
          "INVALID_LEDGER_ASSET",
          400,
          `${position}.asset is invalid`,
        );
      if (!(accounts as readonly string[]).includes(entry.account))
        throw new ApiError(
          "INVALID_LEDGER_ACCOUNT",
          400,
          `${position}.account is invalid`,
        );
      if (entry.entryType !== "DEBIT" && entry.entryType !== "CREDIT")
        throw new ApiError(
          "INVALID_LEDGER_DIRECTION",
          400,
          `${position}.entryType is invalid`,
        );
      const parsed = parsePositiveDecimal(entry.amount);
      return { ...entry, parsed };
    });

    const scale = parsedEntries.reduce(
      (maximum, entry) => Math.max(maximum, entry.parsed.fraction.length),
      0,
    );
    const totals = new Map<Asset, { debit: bigint; credit: bigint }>();
    for (const entry of parsedEntries) {
      const coefficient = BigInt(
        `${entry.parsed.whole}${entry.parsed.fraction.padEnd(scale, "0")}`,
      );
      const total = totals.get(entry.asset) ?? { debit: 0n, credit: 0n };
      if (entry.entryType === "DEBIT") total.debit += coefficient;
      else total.credit += coefficient;
      totals.set(entry.asset, total);
    }
    if ([...totals.values()].some((total) => total.debit !== total.credit))
      throw new ApiError("UNBALANCED_LEDGER_TRANSACTION", 422);

    const userIds = [...new Set(parsedEntries.map((entry) => entry.userId))];
    const existingUsers = await this.database
      .collection<UserDocument>("users")
      .find({ _id: { $in: userIds } }, { session, projection: { _id: 1 } })
      .toArray();
    if (existingUsers.length !== userIds.length)
      throw new ApiError("LEDGER_USER_NOT_FOUND", 422);

    const transactionId = randomUUID();
    const createdAt = new Date();
    const documents: PhaseOneLedgerEntryDocument[] = parsedEntries.map(
      (entry) => ({
        _id: randomUUID(),
        transactionId,
        userId: entry.userId,
        asset: entry.asset,
        account: entry.account,
        entryType: entry.entryType,
        amount: entry.parsed.decimal,
        referenceType,
        referenceId,
        description,
        ...(input.createdByType
          ? { createdByType: input.createdByType }
          : {}),
        ...(input.createdById !== undefined
          ? { createdById: input.createdById }
          : {}),
        createdAt,
      }),
    );
    try {
      await this.database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .insertMany(documents, { session, ordered: true });
    } catch (error) {
      if (isDuplicateKeyError(error))
        throw new ApiError("DUPLICATE_LEDGER_ENTRY", 409);
      throw error;
    }
    return transactionId;
  }

  async record(
    session: ClientSession,
    input: {
      entries: Entry[];
      referenceType: string;
      referenceId: string;
      userId?: string | null;
      createdByType?: "SYSTEM" | "MANAGER";
      createdById?: string | null;
      description: string;
    },
  ) {
    nonEmpty(input.referenceType, "referenceType");
    nonEmpty(input.referenceId, "referenceId");
    nonEmpty(input.description, "description");
    const totals = new Map<string, { debit: bigint; credit: bigint }>();
    for (const entry of input.entries) {
      let amountUnits: bigint;
      try {
        amountUnits = toUnits(entry.amount);
      } catch {
        throw new ApiError("INVALID_LEDGER_AMOUNT", 400);
      }
      if (amountUnits <= 0n) throw new Error("Ledger amounts must be positive");
      const total = totals.get(entry.currency) ?? { debit: 0n, credit: 0n };
      total[entry.side === "DEBIT" ? "debit" : "credit"] += amountUnits;
      totals.set(entry.currency, total);
    }
    if (
      input.entries.length < 2 ||
      [...totals.values()].some((total) => total.debit !== total.credit)
    )
      throw new Error("Unbalanced ledger transaction");

    const transactionId = require("node:crypto").randomUUID();
    const now = new Date();
    const documents: LedgerEntryDocument[] = input.entries.map((entry) => ({
      _id: require("node:crypto").randomUUID(),
      transaction_id: transactionId,
      account_code: entry.account,
      related_user_id: entry.userId ?? input.userId ?? null,
      reference_type: input.referenceType,
      reference_id: input.referenceId,
      amount: Decimal128.fromString(entry.amount),
      currency: entry.currency as "IRR" | "USDT",
      entry_type: entry.side,
      created_by_type: input.createdByType ?? "SYSTEM",
      created_by_id: input.createdById ?? null,
      description: input.description,
      created_at: now,
    }));
    await this.database
      .collection<LedgerEntryDocument>("ledger_entries")
      .insertMany(documents, { session, ordered: true });
    return transactionId;
  }
}

function parsePositiveDecimal(value: unknown, allowZero = false) {
  if (typeof value !== "string" || !decimalPattern.test(value))
    throw new ApiError("INVALID_LEDGER_AMOUNT", 400);
  let decimal: Decimal128;
  try {
    decimal = Decimal128.fromString(value);
  } catch {
    throw new ApiError("INVALID_LEDGER_AMOUNT", 400);
  }
  const [whole, fraction = ""] = value.split(".");
  const isZero = !/[1-9]/.test(value);
  if (isZero && !allowZero) throw new ApiError("INVALID_LEDGER_AMOUNT", 400);
  return { decimal, whole, fraction, isZero };
}

function nonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0)
    throw new ApiError("INVALID_LEDGER_REFERENCE", 400, `${field} is required`);
  return value.trim();
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === 11000
  );
}
