import { Decimal128, Document } from "mongodb";

/** Currency used by the legacy financial endpoints. */
export type Currency = "IRR" | "USDT";
export type Asset = "IRR" | "GOLD";
export type OrderType = "BUY" | "SELL";
export type OrderStatus =
  | "PENDING"
  | "RESERVED"
  | "PROCESSING"
  | "SUCCEEDED"
  | "FAILED"
  | "UNKNOWN"
  | "RECONCILIATION_REQUIRED";
export type LedgerAccount =
  | "USER_WALLET_AVAILABLE"
  | "USER_WALLET_RESERVED"
  | "EXTERNAL_PROVIDER"
  | "SYSTEM_CLEARING";

export interface UserDocument extends Document {
  _id: string;
  name: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface PhaseOneWalletDocument extends Document {
  _id: string;
  userId: string;
  asset: Asset;
  availableBalance: Decimal128;
  reservedBalance: Decimal128;
  createdAt: Date;
  updatedAt: Date;
}

export interface PhaseOneLedgerEntryDocument extends Document {
  _id: string;
  transactionId: string;
  userId: string;
  asset: Asset;
  account: LedgerAccount;
  entryType: "DEBIT" | "CREDIT";
  amount: Decimal128;
  referenceType: string;
  referenceId: string;
  description: string;
  createdByType?: "SYSTEM" | "MANAGER";
  createdById?: string | null;
  createdAt: Date;
}

export interface OrderDocument extends Document {
  _id: string;
  userId: string;
  type: OrderType;
  status: OrderStatus;
  asset: Asset;
  amount: Decimal128;
  price: Decimal128;
  totalPrice: Decimal128;
  idempotencyKey: string;
  providerRequestId?: string;
  failureReason?: string | null;
  roundingDustIrr?: string;
  processingLeaseUntil?: Date | null;
  processingLeaseToken?: string | null;
  stateTransitions: Array<{
    from: OrderStatus | null;
    to: OrderStatus;
    at: Date;
    reason?: string;
  }>;
  createdAt: Date;
  updatedAt: Date;
}

export type MockProviderStatus = "EXECUTED" | "REJECTED";

export interface MockProviderOrderDocument extends Document {
  _id: string;
  orderId: string;
  requestHash: string;
  status: MockProviderStatus;
  response: {
    orderId: string;
    status: MockProviderStatus;
    executedAmount: Decimal128;
    price: Decimal128;
    totalPrice: Decimal128;
  } | null;
  rejectionReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PhaseOneIdempotencyDocument extends Document {
  _id: string;
  userId: string;
  key: string;
  requestHash: string;
  operationType: string;
  resourceId: string | null;
  status: "PROCESSING" | "COMPLETED";
  response: unknown;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date | null;
}

export interface WalletDocument extends Document {
  _id: string;
  user_id: string;
  currency: Currency;
  available_balance: Decimal128;
  reserved_balance: Decimal128;
  created_at: Date;
  updated_at: Date;
}

export interface LedgerEntryDocument extends Document {
  _id: string;
  transaction_id: string;
  account_code: string;
  related_user_id: string | null;
  reference_type: string;
  reference_id: string;
  amount: Decimal128;
  currency: Currency;
  entry_type: "DEBIT" | "CREDIT";
  created_by_type: "SYSTEM" | "MANAGER";
  created_by_id: string | null;
  description: string;
  created_at: Date;
}

export interface IdempotencyDocument extends Document {
  _id: string;
  scope: string;
  key: string;
  request_hash: string;
  response: unknown;
  status: "IN_PROGRESS" | "SUCCEEDED" | "FAILED" | "COMPLETED";
  created_at: Date;
}
