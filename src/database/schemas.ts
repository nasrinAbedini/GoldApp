import { Decimal128 } from "mongodb";
import { Schema } from "mongoose";

const commonOptions = {
  autoCreate: false,
  autoIndex: false,
  minimize: false,
  strict: false,
  versionKey: false,
} as const;

const isLegacyWallet = function (this: { user_id?: string }) {
  return this.user_id != null;
};
const isCanonicalWallet = function (this: { userId?: string }) {
  return (this as { user_id?: string }).user_id == null;
};
const isLegacyLedgerEntry = function (this: { transaction_id?: string }) {
  return this.transaction_id != null;
};
const isCanonicalLedgerEntry = function (this: { transactionId?: string }) {
  return (this as { transaction_id?: string }).transaction_id == null;
};
const isLegacyIdempotency = function (this: { scope?: string }) {
  return this.scope != null;
};
const isCanonicalIdempotency = function (this: { userId?: string }) {
  return (this as { scope?: string }).scope == null;
};

function normalizedDecimal(value: Decimal128): string | null {
  if (value == null || typeof value.toString !== "function") return null;
  const text = value.toString();
  return /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? text : null;
}

const nonNegativeDecimal = {
  validator(value: Decimal128) {
    const text = normalizedDecimal(value);
    return text != null && !text.startsWith("-");
  },
  message: "Balance must not be negative",
};

const positiveDecimal = {
  validator(value: Decimal128) {
    const text = normalizedDecimal(value);
    return text != null && !text.startsWith("-") && /[1-9]/.test(text);
  },
  message: "Amount must be greater than zero",
};

export const userSchema: Schema = new Schema(
  {
    _id: { type: String, required: true },
    name: { type: String, required: true, trim: true, minlength: 1 },
  },
  {
    ...commonOptions,
    collection: "users",
    timestamps: true,
    strict: true,
  },
);

/**
 * Canonical wallet fields use camelCase and IRR/GOLD. The snake_case fields
 * remain during the separate migration of the already-running IRR/USDT API.
 */
export const walletSchema: Schema = new Schema(
  {
    _id: { type: String, required: true },
    userId: { type: String, required: isCanonicalWallet },
    asset: { type: String, enum: ["IRR", "GOLD"], required: isCanonicalWallet },
    availableBalance: {
      type: Schema.Types.Decimal128,
      required: isCanonicalWallet,
      default: () => Decimal128.fromString("0"),
      min: 0,
      validate: nonNegativeDecimal,
    },
    reservedBalance: {
      type: Schema.Types.Decimal128,
      required: isCanonicalWallet,
      default: () => Decimal128.fromString("0"),
      min: 0,
      validate: nonNegativeDecimal,
    },
    createdAt: { type: Date, required: isCanonicalWallet },
    updatedAt: { type: Date, required: isCanonicalWallet },
    // Existing persistence fields kept for compatibility with the current API.
    user_id: { type: String, required: isLegacyWallet },
    currency: { type: String, enum: ["IRR", "USDT"], required: isLegacyWallet },
    available_balance: {
      type: Schema.Types.Decimal128,
      required: isLegacyWallet,
      min: 0,
      validate: nonNegativeDecimal,
    },
    reserved_balance: {
      type: Schema.Types.Decimal128,
      required: isLegacyWallet,
      min: 0,
      validate: nonNegativeDecimal,
    },
    created_at: { type: Date, required: isLegacyWallet },
    updated_at: { type: Date, required: isLegacyWallet },
  },
  { ...commonOptions, collection: "wallets", timestamps: true },
);
walletSchema.index(
  { userId: 1, asset: 1 },
  {
    unique: true,
    name: "wallet_user_asset_unique",
    partialFilterExpression: { userId: { $type: "string" } },
  },
);

/**
 * Ledger rows are insert-only in application services. `immutable` protects
 * canonical fields through normal Mongoose document updates; raw driver access
 * and database administrators remain outside that guarantee.
 */
export const ledgerEntrySchema: Schema = new Schema(
  {
    _id: { type: String, required: true, immutable: true },
    transactionId: {
      type: String,
      required: isCanonicalLedgerEntry,
      immutable: true,
    },
    userId: {
      type: String,
      required: isCanonicalLedgerEntry,
      immutable: true,
    },
    asset: {
      type: String,
      enum: ["IRR", "GOLD"],
      required: isCanonicalLedgerEntry,
      immutable: true,
    },
    account: {
      type: String,
      enum: [
        "USER_WALLET_AVAILABLE",
        "USER_WALLET_RESERVED",
        "EXTERNAL_PROVIDER",
        "SYSTEM_CLEARING",
      ],
      required: isCanonicalLedgerEntry,
      immutable: true,
    },
    entryType: {
      type: String,
      enum: ["DEBIT", "CREDIT"],
      required: isCanonicalLedgerEntry,
      immutable: true,
    },
    amount: {
      type: Schema.Types.Decimal128,
      required: true,
      min: 0,
      validate: positiveDecimal,
      immutable: true,
    },
    referenceType: {
      type: String,
      required: isCanonicalLedgerEntry,
      immutable: true,
    },
    referenceId: {
      type: String,
      required: isCanonicalLedgerEntry,
      immutable: true,
    },
    description: {
      type: String,
      required: isCanonicalLedgerEntry,
      immutable: true,
    },
    createdByType: {
      type: String,
      enum: ["SYSTEM", "MANAGER"],
      immutable: true,
    },
    createdById: { type: String, default: null, immutable: true },
    createdAt: {
      type: Date,
      required: isCanonicalLedgerEntry,
      immutable: true,
    },
    // Existing fields are retained until the API's data model is migrated.
    transaction_id: {
      type: String,
      required: isLegacyLedgerEntry,
      immutable: true,
    },
    account_code: {
      type: String,
      enum: [
        "USER_WALLET_AVAILABLE",
        "USER_WALLET_RESERVED",
        "ADJUSTMENT_CLEARING",
      ],
      required: isLegacyLedgerEntry,
      immutable: true,
    },
    related_user_id: { type: String, default: null, immutable: true },
    reference_type: {
      type: String,
      required: isLegacyLedgerEntry,
      immutable: true,
    },
    reference_id: {
      type: String,
      required: isLegacyLedgerEntry,
      immutable: true,
    },
    currency: {
      type: String,
      enum: ["IRR", "USDT"],
      required: isLegacyLedgerEntry,
      immutable: true,
    },
    entry_type: {
      type: String,
      enum: ["DEBIT", "CREDIT"],
      required: isLegacyLedgerEntry,
      immutable: true,
    },
    created_by_type: {
      type: String,
      enum: ["SYSTEM", "MANAGER"],
      immutable: true,
    },
    created_by_id: { type: String, default: null, immutable: true },
    created_at: { type: Date, required: isLegacyLedgerEntry, immutable: true },
  },
  { ...commonOptions, collection: "ledger_entries" },
);
const rejectLedgerMutation = () => {
  throw new Error("Ledger entries are append-only");
};
ledgerEntrySchema.pre(
  [
    "updateOne",
    "updateMany",
    "replaceOne",
    "findOneAndUpdate",
    "findOneAndReplace",
    "deleteOne",
    "deleteMany",
    "findOneAndDelete",
  ],
  rejectLedgerMutation,
);
ledgerEntrySchema.pre(
  "deleteOne",
  { document: true, query: false },
  rejectLedgerMutation,
);
ledgerEntrySchema.index(
  { userId: 1, createdAt: -1 },
  {
    name: "ledger_user_created",
    partialFilterExpression: { userId: { $type: "string" } },
  },
);
ledgerEntrySchema.index(
  { transactionId: 1 },
  {
    name: "ledger_transaction_lookup",
    partialFilterExpression: { transactionId: { $type: "string" } },
  },
);
ledgerEntrySchema.index(
  { referenceType: 1, referenceId: 1 },
  {
    name: "ledger_reference_lookup_canonical",
    partialFilterExpression: { referenceType: { $type: "string" } },
  },
);
ledgerEntrySchema.index(
  {
    referenceType: 1,
    referenceId: 1,
    userId: 1,
    asset: 1,
    account: 1,
    entryType: 1,
  },
  {
    unique: true,
    name: "ledger_business_event_leg_unique",
    partialFilterExpression: {
      referenceType: { $type: "string" },
      referenceId: { $type: "string" },
      userId: { $type: "string" },
    },
  },
);

export const orderSchema: Schema = new Schema(
  {
    _id: { type: String, required: true },
    userId: { type: String, required: true },
    type: { type: String, enum: ["BUY", "SELL"], required: true },
    status: {
      type: String,
      enum: [
        "PENDING",
        "RESERVED",
        "PROCESSING",
        "SUCCEEDED",
        "FAILED",
        "UNKNOWN",
        "RECONCILIATION_REQUIRED",
      ],
      required: true,
    },
    asset: { type: String, enum: ["IRR", "GOLD"], required: true },
    amount: {
      type: Schema.Types.Decimal128,
      required: true,
      min: 0,
      validate: positiveDecimal,
    },
    price: {
      type: Schema.Types.Decimal128,
      required: true,
      min: 0,
      validate: positiveDecimal,
    },
    totalPrice: {
      type: Schema.Types.Decimal128,
      required: true,
      min: 0,
      validate: positiveDecimal,
    },
    idempotencyKey: { type: String, required: true },
    providerRequestId: { type: String, default: undefined },
    failureReason: { type: String, default: null },
    roundingDustIrr: { type: String, default: "0" },
    processingLeaseUntil: { type: Date, default: null },
    processingLeaseToken: { type: String, default: null },
    stateTransitions: {
      type: [
        new Schema(
          {
            from: { type: String, default: null },
            to: {
              type: String,
              enum: [
                "PENDING",
                "RESERVED",
                "PROCESSING",
                "SUCCEEDED",
                "FAILED",
                "UNKNOWN",
                "RECONCILIATION_REQUIRED",
              ],
              required: true,
            },
            at: { type: Date, required: true },
            reason: { type: String },
          },
          { _id: false, strict: true },
        ),
      ],
      required: true,
    },
  },
  {
    ...commonOptions,
    collection: "orders",
    timestamps: true,
    strict: true,
  },
);
orderSchema.index({ userId: 1, createdAt: -1 }, { name: "order_user_created" });
orderSchema.index(
  { status: 1, processingLeaseUntil: 1, createdAt: 1 },
  { name: "order_recovery_lease" },
);
orderSchema.index(
  { status: 1, createdAt: -1 },
  { name: "order_status_created" },
);

export const mockProviderOrderSchema: Schema = new Schema(
  {
    _id: { type: String, required: true },
    orderId: { type: String, required: true, unique: true },
    requestHash: { type: String, required: true },
    status: { type: String, enum: ["EXECUTED", "REJECTED"], required: true },
    response: { type: Schema.Types.Mixed, default: null },
    rejectionReason: { type: String, default: null },
  },
  {
    ...commonOptions,
    collection: "mock_provider_orders",
    timestamps: true,
    strict: true,
  },
);
mockProviderOrderSchema.index(
  { orderId: 1 },
  { unique: true, name: "mock_provider_order_id_unique" },
);
orderSchema.index(
  { providerRequestId: 1 },
  {
    unique: true,
    name: "order_provider_request_unique",
    partialFilterExpression: { providerRequestId: { $type: "string" } },
  },
);

export const idempotencySchema: Schema = new Schema(
  {
    _id: { type: String, required: true },
    userId: { type: String, required: isCanonicalIdempotency },
    key: { type: String, required: true },
    requestHash: { type: String, required: isCanonicalIdempotency },
    operationType: { type: String, required: isCanonicalIdempotency },
    resourceId: { type: String, default: null },
    status: {
      type: String,
      enum: ["PROCESSING", "COMPLETED", "IN_PROGRESS", "SUCCEEDED", "FAILED"],
      required: true,
    },
    response: { type: Schema.Types.Mixed, default: null },
    createdAt: { type: Date, required: isCanonicalIdempotency },
    updatedAt: { type: Date, required: isCanonicalIdempotency },
    expiresAt: { type: Date, default: null },
    // Existing scope/hash/timestamp fields remain for the current API.
    scope: { type: String, required: isLegacyIdempotency },
    request_hash: { type: String, required: isLegacyIdempotency },
    created_at: { type: Date, required: isLegacyIdempotency },
  },
  { ...commonOptions, collection: "idempotency_keys", timestamps: true },
);
idempotencySchema.index(
  { userId: 1, key: 1 },
  {
    unique: true,
    name: "idempotency_user_key_unique",
    partialFilterExpression: { userId: { $type: "string" } },
  },
);
