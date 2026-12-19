import { Injectable } from "@nestjs/common";
import { Document, Filter } from "mongodb";
import { ApiError } from "../common/errors";
import { MongoDatabase } from "../database/database.module";
import {
  Asset,
  Currency,
  LedgerEntryDocument,
  PhaseOneLedgerEntryDocument,
  PhaseOneWalletDocument,
  WalletDocument,
} from "../database/documents";
import {
  addDecimals,
  compareDecimals,
  decimalToString,
  negateDecimal,
  parseExactDecimal,
  subtractDecimals,
  type ExactDecimal,
  zeroDecimal,
} from "./exact-decimal";
import { ReconciliationQueryInput } from "./dto/input/reconciliation-query.input";
import { ReconciliationPageOutput } from "./dto/output/reconciliation-page.output";
import { WalletDiscrepancyOutput } from "./dto/output/wallet-discrepancy.output";

type ReconciliationAsset = Asset | Currency;
type WalletKey = { userId: string; asset: ReconciliationAsset };
type LegacyLedgerTotal = {
  _id: {
    user_id: string;
    currency: Currency;
    account_code: string;
    entry_type: "DEBIT" | "CREDIT";
  };
  total: { toString(): string };
};
type CanonicalLedgerTotal = {
  _id: {
    userId: string;
    asset: Asset;
    account: string;
    entryType: "DEBIT" | "CREDIT";
  };
  total: { toString(): string };
};

const walletAccountByBucket = {
  available: "USER_WALLET_AVAILABLE",
  reserved: "USER_WALLET_RESERVED",
} as const;

@Injectable()
export class ReconciliationService {
  constructor(private readonly database: MongoDatabase) {}

  async scan(
    query: ReconciliationQueryInput,
  ): Promise<ReconciliationPageOutput> {
    const limit = query.limit ?? 100;
    const after = query.cursor ? this.decodeCursor(query.cursor) : undefined;

    return this.database.transaction(async (session) => {
      const legacyWalletFilter: Filter<WalletDocument> = after
        ? {
            $or: [
              { user_id: { $gt: after.userId } },
              {
                user_id: after.userId,
                currency: { $gt: after.asset as Currency },
              },
            ],
          }
        : {};
      const canonicalWalletFilter: Filter<PhaseOneWalletDocument> = after
        ? {
            $or: [
              { userId: { $gt: after.userId } },
              {
                userId: after.userId,
                asset: { $gt: after.asset as Asset },
              },
            ],
          }
        : {};

      const legacyWalletKeys = await this.database
        .collection<WalletDocument>("wallets")
        .find(legacyWalletFilter, {
          session,
          projection: { _id: 0, user_id: 1, currency: 1 },
        })
        .sort({ user_id: 1, currency: 1 })
        .limit(limit + 1)
        .toArray();
      const canonicalWalletKeys = await this.database
        .collection<PhaseOneWalletDocument>("wallets")
        .find(canonicalWalletFilter, {
          session,
          projection: { _id: 0, userId: 1, asset: 1 },
        })
        .sort({ userId: 1, asset: 1 })
        .limit(limit + 1)
        .toArray();

      const legacyLedgerMatch: Document = {
        account_code: { $in: Object.values(walletAccountByBucket) },
        related_user_id: { $type: "string" },
        ...(after
          ? {
              $or: [
                { related_user_id: { $gt: after.userId } },
                {
                  related_user_id: after.userId,
                  currency: { $gt: after.asset },
                },
              ],
            }
          : {}),
      };
      const canonicalLedgerMatch: Document = {
        account: { $in: Object.values(walletAccountByBucket) },
        userId: { $type: "string" },
        ...(after
          ? {
              $or: [
                { userId: { $gt: after.userId } },
                { userId: after.userId, asset: { $gt: after.asset } },
              ],
            }
          : {}),
      };

      const legacyLedgerKeys = await this.database
        .collection<LedgerEntryDocument>("ledger_entries")
        .aggregate<WalletKey>(
          [
            { $match: legacyLedgerMatch },
            {
              $group: {
                _id: { userId: "$related_user_id", asset: "$currency" },
              },
            },
            {
              $project: { _id: 0, userId: "$_id.userId", asset: "$_id.asset" },
            },
            { $sort: { userId: 1, asset: 1 } },
            { $limit: limit + 1 },
          ],
          { session },
        )
        .toArray();
      const canonicalLedgerKeys = await this.database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .aggregate<WalletKey>(
          [
            { $match: canonicalLedgerMatch },
            {
              $group: {
                _id: { userId: "$userId", asset: "$asset" },
              },
            },
            {
              $project: { _id: 0, userId: "$_id.userId", asset: "$_id.asset" },
            },
            { $sort: { userId: 1, asset: 1 } },
            { $limit: limit + 1 },
          ],
          { session },
        )
        .toArray();

      const allKeys = mergeKeys(
        legacyWalletKeys.map((key) => ({
          userId: key.user_id,
          asset: key.currency,
        })),
        canonicalWalletKeys.map((key) => ({
          userId: key.userId,
          asset: key.asset,
        })),
        legacyLedgerKeys,
        canonicalLedgerKeys,
      );
      const pageKeys = allKeys.slice(0, limit);
      const hasMore = allKeys.length > limit;
      if (pageKeys.length === 0) return { discrepancies: [], nextCursor: null };

      const legacyPairs: Array<{ user_id: string; currency: Currency }> = [];
      const legacyLedgerPairs: Array<{
        related_user_id: string;
        currency: Currency;
      }> = [];
      const canonicalPairs: Array<{ userId: string; asset: Asset }> = [];
      for (const key of pageKeys) {
        if (key.asset === "IRR" || key.asset === "USDT") {
          legacyPairs.push({
            user_id: key.userId,
            currency: key.asset,
          });
          legacyLedgerPairs.push({
            related_user_id: key.userId,
            currency: key.asset,
          });
        }
        if (key.asset === "IRR" || key.asset === "GOLD")
          canonicalPairs.push({
            userId: key.userId,
            asset: key.asset,
          });
      }

      const legacyWallets = legacyPairs.length
        ? await this.database
            .collection<WalletDocument>("wallets")
            .find({ $or: legacyPairs }, { session })
            .toArray()
        : [];
      const canonicalWallets = canonicalPairs.length
        ? await this.database
            .collection<PhaseOneWalletDocument>("wallets")
            .find({ $or: canonicalPairs }, { session })
            .toArray()
        : [];

      const legacyTotals = await this.database
        .collection<LedgerEntryDocument>("ledger_entries")
        .aggregate<LegacyLedgerTotal>(
          [
            {
              $match: {
                $and: [
                  {
                    account_code: {
                      $in: Object.values(walletAccountByBucket),
                    },
                    related_user_id: { $type: "string" },
                  },
                  {
                    $or: legacyLedgerPairs.length
                      ? legacyLedgerPairs
                      : [{ _id: null }],
                  },
                ],
              },
            },
            {
              $group: {
                _id: {
                  user_id: "$related_user_id",
                  currency: "$currency",
                  account_code: "$account_code",
                  entry_type: "$entry_type",
                },
                total: { $sum: "$amount" },
              },
            },
          ],
          { session },
        )
        .toArray();
      const canonicalTotals = await this.database
        .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
        .aggregate<CanonicalLedgerTotal>(
          [
            {
              $match: {
                $and: [
                  {
                    account: { $in: Object.values(walletAccountByBucket) },
                    userId: { $type: "string" },
                  },
                  {
                    $or: canonicalPairs.length
                      ? canonicalPairs
                      : [{ _id: null }],
                  },
                ],
              },
            },
            {
              $group: {
                _id: {
                  userId: "$userId",
                  asset: "$asset",
                  account: "$account",
                  entryType: "$entryType",
                },
                total: { $sum: "$amount" },
              },
            },
          ],
          { session },
        )
        .toArray();

      const balances = new Map<
        string,
        { available: ExactDecimal; reserved: ExactDecimal }
      >();
      const canonicalWalletByKey = new Map<string, PhaseOneWalletDocument>();
      for (const key of pageKeys)
        balances.set(keyOf(key), {
          available: zeroDecimal(),
          reserved: zeroDecimal(),
        });
      for (const wallet of legacyWallets) {
        const key = keyOf({ userId: wallet.user_id, asset: wallet.currency });
        const current = balances.get(key)!;
        current.available = addDecimals(
          current.available,
          parseExactDecimal(wallet.available_balance.toString()),
        );
        current.reserved = addDecimals(
          current.reserved,
          parseExactDecimal(wallet.reserved_balance.toString()),
        );
      }
      for (const wallet of canonicalWallets) {
        const key = keyOf({ userId: wallet.userId, asset: wallet.asset });
        const current = balances.get(key)!;
        current.available = addDecimals(
          current.available,
          parseExactDecimal(wallet.availableBalance.toString()),
        );
        current.reserved = addDecimals(
          current.reserved,
          parseExactDecimal(wallet.reservedBalance.toString()),
        );
        canonicalWalletByKey.set(key, wallet);
      }

      const ledgerBalances = new Map<string, ExactDecimal>();
      const addLedgerTotal = (
        key: WalletKey,
        account: string,
        entryType: "DEBIT" | "CREDIT",
        amount: string,
      ) => {
        const bucket =
          account === walletAccountByBucket.available
            ? "available"
            : "reserved";
        const totalKey = `${keyOf(key)}|${bucket}`;
        const signed = parseExactDecimal(amount);
        const current = ledgerBalances.get(totalKey) ?? zeroDecimal();
        ledgerBalances.set(
          totalKey,
          addDecimals(
            current,
            entryType === "CREDIT" ? signed : negateDecimal(signed),
          ),
        );
      };
      for (const row of legacyTotals)
        addLedgerTotal(
          { userId: row._id.user_id, asset: row._id.currency },
          row._id.account_code,
          row._id.entry_type,
          row.total.toString(),
        );
      for (const row of canonicalTotals)
        addLedgerTotal(
          { userId: row._id.userId, asset: row._id.asset },
          row._id.account,
          row._id.entryType,
          row.total.toString(),
        );

      const canonicalPairsForOpenings = canonicalWallets.map((wallet) => ({
        userId: wallet.userId,
        asset: wallet.asset,
      }));
      const openingEntries = canonicalPairsForOpenings.length
        ? await this.database
            .collection<PhaseOneLedgerEntryDocument>("ledger_entries")
            .find(
              {
                referenceType: "OPENING_BALANCE",
                account: walletAccountByBucket.available,
                entryType: "CREDIT",
                $or: canonicalPairsForOpenings,
              },
              { session, projection: { _id: 0, userId: 1, asset: 1 } },
            )
            .toArray()
        : [];
      const openingBalanceKeys = new Set(
        openingEntries.map((entry) =>
          keyOf({ userId: entry.userId, asset: entry.asset }),
        ),
      );

      const discrepancies: WalletDiscrepancyOutput[] = [];
      for (const key of pageKeys) {
        const walletBalance = balances.get(keyOf(key))!;
        const calculatedAvailable =
          ledgerBalances.get(`${keyOf(key)}|available`) ?? zeroDecimal();
        const missingOpeningBalance =
          key.asset !== "USDT" &&
          canonicalWalletByKey.has(keyOf(key)) &&
          !openingBalanceKeys.has(keyOf(key)) &&
          compareDecimals(walletBalance.available, calculatedAvailable) > 0;

        for (const bucket of ["available", "reserved"] as const) {
          const recorded = walletBalance[bucket];
          const calculated =
            bucket === "available"
              ? calculatedAvailable
              : (ledgerBalances.get(`${keyOf(key)}|${bucket}`) ??
                zeroDecimal());
          const balanceMismatch = compareDecimals(recorded, calculated) !== 0;
          if (
            balanceMismatch ||
            (bucket === "available" && missingOpeningBalance)
          ) {
            discrepancies.push({
              userId: key.userId,
              asset: key.asset,
              balanceType: bucket,
              recordedBalance: decimalToString(recorded),
              calculatedBalance: decimalToString(calculated),
              difference: decimalToString(
                subtractDecimals(recorded, calculated),
              ),
              ...(bucket === "available" && missingOpeningBalance
                ? { reason: "MISSING_OPENING_BALANCE" as const }
                : {}),
            });
          }
        }
      }

      const last = pageKeys.at(-1);
      return {
        discrepancies,
        nextCursor: hasMore && last ? `${last.userId}|${last.asset}` : null,
      };
    });
  }

  private decodeCursor(cursor: string): WalletKey {
    const parts = cursor.split("|");
    const [userId, asset] = parts;
    if (
      parts.length !== 2 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        userId,
      ) ||
      !["IRR", "GOLD", "USDT"].includes(asset)
    )
      throw new ApiError("INVALID_RECONCILIATION_CURSOR", 400);
    return { userId, asset: asset as ReconciliationAsset };
  }
}

function keyOf(key: WalletKey) {
  return `${key.userId}|${key.asset}`;
}

function mergeKeys(...groups: WalletKey[][]): WalletKey[] {
  const unique = new Map<string, WalletKey>();
  for (const key of groups.flat()) unique.set(keyOf(key), key);
  return [...unique.values()].sort(
    (left, right) =>
      compareText(left.userId, right.userId) ||
      compareText(left.asset, right.asset),
  );
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}
