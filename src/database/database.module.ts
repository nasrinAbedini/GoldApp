import {
  Global,
  Logger,
  Module,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import * as os from "node:os";
import { Collection, Db, Document, MongoClient } from "mongodb";
import { Connection, createConnection } from "mongoose";
import {
  idempotencySchema,
  ledgerEntrySchema,
  mockProviderOrderSchema,
  orderSchema,
  userSchema,
  walletSchema,
} from "./schemas";

export class MongoDatabase implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MongoDatabase.name);
  private connection!: Connection;
  private client!: MongoClient;
  private database!: Db;

  async onModuleInit() {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error("MONGODB_URI must be configured");
    this.connection = await createConnection(uri, {
      appName: "bezix-wallet",
      runtimeAdapters: { os },
      retryWrites: true,
      serverSelectionTimeoutMS: 10_000,
    }).asPromise();
    this.client = this.connection.getClient() as unknown as MongoClient;
    const hello = await this.client.db("admin").command({ hello: 1 });
    if (!hello.setName || !hello.isWritablePrimary) {
      await this.connection.close();
      throw new Error(
        "MongoDB must be a writable replica set member; transactions require replica-set mode",
      );
    }
    const configuredDbName = process.env.MONGODB_DATABASE;
    this.database = (configuredDbName
      ? this.client.db(configuredDbName)
      : this.connection.db!) as unknown as Db;
    if (!this.database.databaseName)
      throw new Error(
        "MONGODB_URI must include a database name or MONGODB_DATABASE must be set",
      );
    this.registerModels();
    await this.ensureCollectionsAndIndexes();
    this.logger.log(
      JSON.stringify({
        event: "mongo_connected",
        database: this.database.databaseName,
      }),
    );
  }

  async onModuleDestroy() {
    if (this.connection) await this.connection.close();
  }

  collection<T extends Document = Document>(name: string): Collection<T> {
    if (!this.database)
      throw new Error("MongoDB connection is not initialized");
    return this.database.collection<T>(name);
  }

  async ping(): Promise<void> {
    if (!this.database)
      throw new Error("MongoDB connection is not initialized");
    await this.database.command({ ping: 1 });
  }

  async transaction<T>(
    operation: (session: import("mongodb").ClientSession) => Promise<T>,
  ): Promise<T> {
    const session = this.client.startSession();
    try {
      let result!: T;
      await session.withTransaction(
        async () => {
          result = await operation(session);
          return result;
        },
        {
          readConcern: { level: "snapshot" },
          readPreference: "primary",
          writeConcern: { w: "majority" },
        },
      );
      return result;
    } finally {
      await session.endSession();
    }
  }

  private async ensureCollectionsAndIndexes() {
    const collections = [
      "users",
      "wallets",
      "ledger_entries",
      "orders",
      "mock_provider_orders",
      "idempotency_keys",
    ];
    const existing = new Set(
      (
        await this.database.listCollections({}, { nameOnly: true }).toArray()
      ).map((item) => item.name),
    );
    const validators: Record<string, Document> = {
      users: {
        $jsonSchema: {
          bsonType: "object",
          required: ["_id", "name", "createdAt", "updatedAt"],
          properties: {
            _id: { bsonType: "string" },
            name: { bsonType: "string", minLength: 1 },
            createdAt: { bsonType: "date" },
            updatedAt: { bsonType: "date" },
          },
        },
      },
      wallets: {
        $or: [
          {
            $jsonSchema: {
              bsonType: "object",
              required: [
                "_id",
                "userId",
                "asset",
                "availableBalance",
                "reservedBalance",
                "createdAt",
                "updatedAt",
              ],
              properties: {
                _id: { bsonType: "string" },
                userId: { bsonType: "string" },
                asset: { enum: ["IRR", "GOLD"] },
                availableBalance: { bsonType: "decimal", minimum: 0 },
                reservedBalance: { bsonType: "decimal", minimum: 0 },
                createdAt: { bsonType: "date" },
                updatedAt: { bsonType: "date" },
              },
            },
          },
          {
            $jsonSchema: {
              bsonType: "object",
              required: [
                "_id",
                "user_id",
                "currency",
                "available_balance",
                "reserved_balance",
                "created_at",
                "updated_at",
              ],
              properties: {
                _id: { bsonType: "string" },
                user_id: { bsonType: "string" },
                currency: { enum: ["IRR", "USDT"] },
                available_balance: { bsonType: "decimal", minimum: 0 },
                reserved_balance: { bsonType: "decimal", minimum: 0 },
                created_at: { bsonType: "date" },
                updated_at: { bsonType: "date" },
              },
            },
          },
        ],
      },
      ledger_entries: {
        $or: [
          {
            $jsonSchema: {
              bsonType: "object",
              required: [
                "_id",
                "transactionId",
                "userId",
                "asset",
                "account",
                "entryType",
                "amount",
                "referenceType",
                "referenceId",
                "description",
                "createdAt",
              ],
              properties: {
                _id: { bsonType: "string" },
                transactionId: { bsonType: "string", minLength: 1 },
                userId: { bsonType: "string", minLength: 1 },
                asset: { enum: ["IRR", "GOLD"] },
                account: {
                  enum: [
                    "USER_WALLET_AVAILABLE",
                    "USER_WALLET_RESERVED",
                    "EXTERNAL_PROVIDER",
                    "SYSTEM_CLEARING",
                  ],
                },
                entryType: { enum: ["DEBIT", "CREDIT"] },
                amount: {
                  bsonType: "decimal",
                  minimum: 0,
                  exclusiveMinimum: true,
                },
                referenceType: { bsonType: "string", minLength: 1 },
                referenceId: { bsonType: "string", minLength: 1 },
                description: { bsonType: "string", minLength: 1 },
                createdByType: { enum: ["SYSTEM", "MANAGER"] },
                createdById: { bsonType: ["string", "null"] },
                createdAt: { bsonType: "date" },
              },
            },
          },
          {
            $jsonSchema: {
              bsonType: "object",
              required: [
                "_id",
                "transaction_id",
                "account_code",
                "reference_type",
                "reference_id",
                "amount",
                "currency",
                "entry_type",
                "created_at",
              ],
              properties: {
                account_code: {
                  enum: [
                    "USER_WALLET_AVAILABLE",
                    "USER_WALLET_RESERVED",
                    "ADJUSTMENT_CLEARING",
                  ],
                },
                amount: {
                  bsonType: "decimal",
                  minimum: 0,
                  exclusiveMinimum: true,
                },
                currency: { enum: ["IRR", "USDT"] },
                entry_type: { enum: ["DEBIT", "CREDIT"] },
                created_by_type: { enum: ["SYSTEM", "MANAGER"] },
              },
            },
          },
        ],
      },
      orders: {
        $jsonSchema: {
          bsonType: "object",
          required: [
            "_id",
            "userId",
            "type",
            "status",
            "asset",
            "amount",
            "price",
            "totalPrice",
            "idempotencyKey",
            "createdAt",
            "updatedAt",
          ],
          properties: {
            _id: { bsonType: "string" },
            userId: { bsonType: "string" },
            type: { enum: ["BUY", "SELL"] },
            status: {
              enum: [
                "PENDING",
                "RESERVED",
                "PROCESSING",
                "SUCCEEDED",
                "FAILED",
                "UNKNOWN",
                "RECONCILIATION_REQUIRED",
              ],
            },
            asset: { enum: ["IRR", "GOLD"] },
            amount: {
              bsonType: "decimal",
              minimum: 0,
              exclusiveMinimum: true,
            },
            price: {
              bsonType: "decimal",
              minimum: 0,
              exclusiveMinimum: true,
            },
            totalPrice: {
              bsonType: "decimal",
              minimum: 0,
              exclusiveMinimum: true,
            },
            idempotencyKey: { bsonType: "string" },
            providerRequestId: { bsonType: ["string", "null"] },
            failureReason: { bsonType: ["string", "null"] },
            roundingDustIrr: {
              bsonType: "string",
            },
            processingLeaseUntil: { bsonType: ["date", "null"] },
            processingLeaseToken: { bsonType: ["string", "null"] },
            stateTransitions: {
              bsonType: "array",
              items: {
                bsonType: "object",
                required: ["from", "to", "at"],
                properties: {
                  from: { bsonType: ["string", "null"] },
                  to: {
                    enum: [
                      "PENDING",
                      "RESERVED",
                      "PROCESSING",
                      "SUCCEEDED",
                      "FAILED",
                      "UNKNOWN",
                      "RECONCILIATION_REQUIRED",
                    ],
                  },
                  at: { bsonType: "date" },
                  reason: { bsonType: "string" },
                },
              },
            },
            createdAt: { bsonType: "date" },
            updatedAt: { bsonType: "date" },
          },
        },
      },
      mock_provider_orders: {
        $jsonSchema: {
          bsonType: "object",
          required: [
            "_id",
            "orderId",
            "requestHash",
            "status",
            "response",
            "rejectionReason",
            "createdAt",
            "updatedAt",
          ],
          properties: {
            _id: { bsonType: "string" },
            orderId: { bsonType: "string" },
            requestHash: { bsonType: "string" },
            status: { enum: ["EXECUTED", "REJECTED"] },
            response: { bsonType: ["object", "null"] },
            rejectionReason: { bsonType: ["string", "null"] },
            createdAt: { bsonType: "date" },
            updatedAt: { bsonType: "date" },
          },
        },
      },
      idempotency_keys: {
        $or: [
          {
            $jsonSchema: {
              bsonType: "object",
              required: [
                "_id",
                "userId",
                "key",
                "requestHash",
                "operationType",
                "status",
                "response",
                "createdAt",
                "updatedAt",
                "expiresAt",
              ],
              properties: {
                _id: { bsonType: "string" },
                userId: { bsonType: "string" },
                key: { bsonType: "string" },
                requestHash: { bsonType: "string" },
                operationType: { bsonType: "string" },
                resourceId: { bsonType: ["string", "null"] },
                status: { enum: ["PROCESSING", "COMPLETED"] },
                createdAt: { bsonType: "date" },
                updatedAt: { bsonType: "date" },
                expiresAt: { bsonType: ["date", "null"] },
              },
            },
          },
          {
            $jsonSchema: {
              bsonType: "object",
              required: [
                "_id",
                "scope",
                "key",
                "request_hash",
                "status",
                "created_at",
              ],
              properties: {
                status: {
                  enum: ["IN_PROGRESS", "COMPLETED", "SUCCEEDED", "FAILED"],
                },
              },
            },
          },
        ],
      },
    };
    for (const name of collections) {
      if (!existing.has(name))
        await this.database.createCollection(name, {
          validator: validators[name],
          validationLevel: "strict",
          validationAction: "error",
        });
      else
        await this.database.command({
          collMod: name,
          validator: validators[name],
          validationLevel: "strict",
          validationAction: "error",
        });
    }

    const wallets = this.collection("wallets");
    const oldWalletIdentityIndex = (await wallets.listIndexes().toArray()).find(
      (index) => index.name === "wallet_user_asset_unique",
    );
    if (
      oldWalletIdentityIndex &&
      !oldWalletIdentityIndex.partialFilterExpression
    )
      await wallets.dropIndex("wallet_user_asset_unique");
    await wallets.createIndex(
      { userId: 1, asset: 1 },
      {
        unique: true,
        name: "wallet_user_asset_unique",
        partialFilterExpression: { userId: { $type: "string" } },
      },
    );
    const legacyWalletIdentityIndex = (
      await wallets.listIndexes().toArray()
    ).find((index) => index.name === "wallet_user_asset_unique_legacy");
    if (
      legacyWalletIdentityIndex &&
      !legacyWalletIdentityIndex.partialFilterExpression
    )
      await wallets.dropIndex("wallet_user_asset_unique_legacy");
    await wallets.createIndex(
      { user_id: 1, currency: 1 },
      {
        unique: true,
        name: "wallet_user_asset_unique_legacy",
        partialFilterExpression: {
          user_id: { $type: "string" },
          currency: { $type: "string" },
        },
      },
    );
    await this.collection("wallets").createIndex(
      { user_id: 1, currency: 1, _id: 1 },
      { name: "wallet_reconciliation_cursor" },
    );
    await this.collection("ledger_entries").createIndex(
      { related_user_id: 1, currency: 1, account_code: 1 },
      { name: "ledger_wallet_balance_scan" },
    );
    await this.collection("ledger_entries").createIndex(
      { account_code: 1, related_user_id: 1, currency: 1, entry_type: 1 },
      { name: "ledger_reconciliation_scan" },
    );
    await this.collection("ledger_entries").createIndex(
      { related_user_id: 1, created_at: -1, _id: -1 },
      { name: "ledger_user_cursor" },
    );
    await this.collection("ledger_entries").createIndex(
      { transaction_id: 1 },
      { name: "ledger_transaction_group" },
    );
    await this.collection("ledger_entries").createIndex(
      { reference_type: 1, reference_id: 1 },
      { name: "ledger_reference_lookup" },
    );
    await this.collection("ledger_entries").createIndex(
      { userId: 1, createdAt: -1 },
      {
        name: "ledger_user_created",
        partialFilterExpression: { userId: { $type: "string" } },
      },
    );
    await this.collection("ledger_entries").createIndex(
      { userId: 1, createdAt: -1, _id: -1 },
      {
        name: "ledger_user_cursor_canonical",
        partialFilterExpression: { userId: { $type: "string" } },
      },
    );
    await this.collection("ledger_entries").createIndex(
      { transactionId: 1 },
      {
        name: "ledger_transaction_lookup",
        partialFilterExpression: { transactionId: { $type: "string" } },
      },
    );
    await this.collection("ledger_entries").createIndex(
      { referenceType: 1, referenceId: 1 },
      {
        name: "ledger_reference_lookup_canonical",
        partialFilterExpression: { referenceType: { $type: "string" } },
      },
    );
    await this.collection("ledger_entries").createIndex(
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
    await this.collection("orders").createIndex(
      { userId: 1, createdAt: -1 },
      { name: "order_user_created" },
    );
    await this.collection("orders").createIndex(
      { status: 1, createdAt: -1 },
      { name: "order_status_created" },
    );
    await this.collection("orders").createIndex(
      { status: 1, processingLeaseUntil: 1, createdAt: 1 },
      { name: "order_recovery_lease" },
    );
    await this.collection("orders").createIndex(
      { providerRequestId: 1 },
      {
        unique: true,
        name: "order_provider_request_unique",
        partialFilterExpression: {
          providerRequestId: { $type: "string" },
        },
      },
    );
    await this.collection("mock_provider_orders").createIndex(
      { orderId: 1 },
      { unique: true, name: "mock_provider_order_id_unique" },
    );
    const idempotencyKeys = this.collection("idempotency_keys");
    const legacyIdempotencyIndex = (
      await idempotencyKeys.listIndexes().toArray()
    ).find((index) => index.name === "idempotency_scope_key_unique");
    if (
      legacyIdempotencyIndex &&
      !legacyIdempotencyIndex.partialFilterExpression
    )
      await idempotencyKeys.dropIndex("idempotency_scope_key_unique");
    await idempotencyKeys.createIndex(
      { scope: 1, key: 1 },
      {
        unique: true,
        name: "idempotency_scope_key_unique",
        partialFilterExpression: { scope: { $type: "string" } },
      },
    );
    await idempotencyKeys.createIndex(
      { userId: 1, key: 1 },
      {
        unique: true,
        name: "idempotency_user_key_unique",
        partialFilterExpression: { userId: { $type: "string" } },
      },
    );
    await idempotencyKeys.createIndex(
      { status: 1, expiresAt: 1 },
      { name: "idempotency_expiry_review" },
    );
  }

  private registerModels() {
    this.connection.model("User", userSchema, "users");
    this.connection.model("Wallet", walletSchema, "wallets");
    this.connection.model("LedgerEntry", ledgerEntrySchema, "ledger_entries");
    this.connection.model("Order", orderSchema, "orders");
    this.connection.model(
      "MockProviderOrder",
      mockProviderOrderSchema,
      "mock_provider_orders",
    );
    this.connection.model(
      "IdempotencyKey",
      idempotencySchema,
      "idempotency_keys",
    );
  }
}

@Global()
@Module({ providers: [MongoDatabase], exports: [MongoDatabase] })
export class DatabaseModule {}
