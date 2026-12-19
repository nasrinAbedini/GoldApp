import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { ClientSession, Decimal128, Filter } from "mongodb";
import { randomUUID } from "node:crypto";
import {
  compareDecimals,
  decimalToString,
  parseExactDecimal,
} from "../common/exact-decimal";
import { ApiError } from "../common/errors";
import { IdempotencyService } from "../idempotency/idempotency.service";
import {
  LedgerService,
  type CanonicalLedgerEntryInput,
} from "../ledger/ledger.service";
import { MongoDatabase } from "../database/database.module";
import {
  OrderDocument,
  OrderStatus,
  OrderType,
  PhaseOneWalletDocument,
} from "../database/documents";
import {
  MockGoldProvider,
  ProviderConnectionFailure,
  ProviderDefinitiveRejection,
  ProviderExecutionRequest,
  ProviderOutcome,
  ProviderOutcomeUnknown,
} from "./mock-gold-provider.service";
import {
  calculateBuyOrder,
  calculateSellOrder,
  type CalculatedOrder,
} from "./order-math";

type BuyOrderInput = {
  userId: string;
  goldAmount: string;
};

type SellOrderInput = {
  userId: string;
  goldAmount: string;
};

type ClaimedOrder = {
  order: OrderDocument;
  token: string;
  previousStatus: OrderStatus;
};

const leaseMilliseconds = 30_000;
const recoveryIntervalMilliseconds = 5_000;

@Injectable()
export class TradingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TradingService.name);
  private recoveryTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly database: MongoDatabase,
    private readonly ledger: LedgerService,
    private readonly idempotency: IdempotencyService,
    private readonly provider: MockGoldProvider,
  ) {}

  onModuleInit(): void {
    void this.recoverPendingOrders().catch((error: unknown) =>
      this.logRecoveryFailure(error),
    );
    this.recoveryTimer = setInterval(() => {
      void this.recoverPendingOrders().catch((error: unknown) =>
        this.logRecoveryFailure(error),
      );
    }, recoveryIntervalMilliseconds);
    this.recoveryTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
  }

  async buy(
    input: BuyOrderInput,
    idempotencyKey: string | undefined,
  ): Promise<OrderOutput> {
    const calculation = calculateBuyOrder(input.goldAmount);
    return this.createAndProcess(
      "BUY",
      input.userId,
      calculation,
      idempotencyKey,
      input,
    );
  }

  async sell(
    input: SellOrderInput,
    idempotencyKey: string | undefined,
  ): Promise<OrderOutput> {
    const calculation = calculateSellOrder(input.goldAmount);
    return this.createAndProcess(
      "SELL",
      input.userId,
      calculation,
      idempotencyKey,
      input,
    );
  }

  async getOrder(userId: string, orderId: string): Promise<OrderOutput> {
    const order = await this.database
      .collection<OrderDocument>("orders")
      .findOne({ _id: orderId, userId });
    if (!order) throw new ApiError("ORDER_NOT_FOUND", 404);
    return toOrderOutput(order);
  }

  async recoverPendingOrders(): Promise<number> {
    const now = new Date();
    const query: Filter<OrderDocument> = {
      $or: [
        { status: { $in: ["RESERVED", "UNKNOWN"] } },
        {
          status: "PROCESSING",
          $or: [
            { processingLeaseUntil: null },
            { processingLeaseUntil: { $exists: false } },
            { processingLeaseUntil: { $lte: now } },
          ],
        },
      ],
    };
    const orders = await this.database
      .collection<OrderDocument>("orders")
      .find(query, { projection: { _id: 1 } })
      .sort({ createdAt: 1, _id: 1 })
      .limit(100)
      .toArray();
    for (const order of orders) await this.processOrder(order._id, true);
    return orders.length;
  }

  private async createAndProcess(
    type: OrderType,
    userId: string,
    calculation: CalculatedOrder,
    key: string | undefined,
    request: BuyOrderInput | SellOrderInput,
  ): Promise<OrderOutput> {
    const scope = `POST:/orders/${type.toLowerCase()}:${userId}`;
    const response = await this.idempotency.run(
      scope,
      key,
      { type, ...request },
      async (session) => {
        const orderId = randomUUID();
        const now = new Date();
        const order: OrderDocument = {
          _id: orderId,
          userId,
          type,
          status: "PENDING",
          asset: "GOLD",
          amount: Decimal128.fromString(calculation.goldAmount),
          price: Decimal128.fromString(calculation.pricePerGram),
          totalPrice: Decimal128.fromString(calculation.totalPriceIrr),
          idempotencyKey: key!,
          providerRequestId: orderId,
          failureReason: null,
          roundingDustIrr: calculation.roundingDustIrr,
          processingLeaseUntil: null,
          processingLeaseToken: null,
          stateTransitions: [{ from: null, to: "PENDING", at: now }],
          createdAt: now,
          updatedAt: now,
        };
        await this.database
          .collection<OrderDocument>("orders")
          .insertOne(order, { session });
        await this.reserveSourceFunds(session, order);
        const reserved = await this.database
          .collection<OrderDocument>("orders")
          .updateOne(
            { _id: orderId, status: "PENDING" },
            {
              $set: {
                status: "RESERVED",
                updatedAt: new Date(),
                stateTransitions: [
                  ...order.stateTransitions,
                  {
                    from: "PENDING",
                    to: "RESERVED",
                    at: new Date(),
                  },
                ],
              },
            },
            { session },
          );
        if (reserved.matchedCount !== 1)
          throw new Error("Order changed before source funds were reserved");
        return { orderId };
      },
    );
    await this.processOrder(response.orderId, false);
    return this.waitForOrderResult(userId, response.orderId);
  }

  private async waitForOrderResult(
    userId: string,
    orderId: string,
  ): Promise<OrderOutput> {
    const deadline = Date.now() + leaseMilliseconds;
    while (Date.now() < deadline) {
      const order = await this.database
        .collection<OrderDocument>("orders")
        .findOne({ _id: orderId, userId });
      if (!order) throw new ApiError("ORDER_NOT_FOUND", 404);
      if (isTerminal(order.status) || order.status === "UNKNOWN")
        return toOrderOutput(order);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new ApiError("ORDER_PROCESSING", 409);
  }

  private async reserveSourceFunds(
    session: ClientSession,
    order: OrderDocument,
  ): Promise<void> {
    const asset = order.type === "BUY" ? "IRR" : "GOLD";
    const amount = order.type === "BUY" ? order.totalPrice : order.amount;
    const wallet = await this.database
      .collection<PhaseOneWalletDocument>("wallets")
      .findOne({ userId: order.userId, asset }, { session });
    if (!wallet) throw new ApiError("WALLET_NOT_FOUND", 404);
    const updated = await this.database
      .collection<PhaseOneWalletDocument>("wallets")
      .updateOne(
        {
          _id: wallet._id,
          availableBalance: { $gte: amount },
        },
        {
          $inc: {
            availableBalance: negative(amount),
            reservedBalance: amount,
          },
          $set: { updatedAt: new Date() },
        },
        { session },
      );
    if (updated.matchedCount !== 1)
      throw new ApiError(
        asset === "IRR"
          ? "INSUFFICIENT_IRR_BALANCE"
          : "INSUFFICIENT_GOLD_BALANCE",
        422,
      );
    await this.ledger.recordTransaction(session, {
      referenceType: "ORDER_RESERVE",
      referenceId: order._id,
      description: `${order.type} order source funds reserved`,
      entries: reserveEntries(order),
    });
  }

  private async processOrder(orderId: string, recover: boolean): Promise<void> {
    const claim = await this.claimOrder(orderId);
    if (!claim) return;

    try {
      if (recover && claim.previousStatus !== "RESERVED") {
        const inquiry = await this.provider.inquire(orderId);
        if (inquiry.status === "EXECUTED") {
          await this.settleSuccess(claim, inquiry.outcome);
          return;
        }
        if (inquiry.status === "REJECTED") {
          await this.settleFailure(claim, inquiry.reason);
          return;
        }
      }

      const outcome = await this.provider.execute(
        orderId,
        providerRequest(claim.order),
      );
      await this.settleSuccess(claim, outcome);
    } catch (error) {
      if (error instanceof ProviderDefinitiveRejection) {
        await this.settleFailure(claim, error.reason);
        return;
      }
      if (error instanceof ProviderConnectionFailure) {
        await this.settleFailure(
          claim,
          "PROVIDER_CONNECTION_FAILED_BEFORE_EXECUTION",
        );
        return;
      }
      if (error instanceof ProviderOutcomeUnknown) {
        await this.markUnknown(claim);
        return;
      }
      await this.markUnknown(claim);
    }
  }

  private async claimOrder(orderId: string): Promise<ClaimedOrder | null> {
    return this.database.transaction(async (session) => {
      const orders = this.database.collection<OrderDocument>("orders");
      const order = await orders.findOne({ _id: orderId }, { session });
      if (!order || isTerminal(order.status)) return null;
      const now = new Date();
      if (
        order.status === "PROCESSING" &&
        order.processingLeaseUntil &&
        order.processingLeaseUntil > now
      )
        return null;
      if (
        order.status !== "RESERVED" &&
        order.status !== "UNKNOWN" &&
        order.status !== "PROCESSING"
      )
        return null;

      const token = randomUUID();
      const filter: Filter<OrderDocument> = {
        _id: orderId,
        status: order.status,
      };
      if (order.status === "PROCESSING") {
        filter.$or = [
          { processingLeaseUntil: null },
          { processingLeaseUntil: { $exists: false } },
          { processingLeaseUntil: { $lte: now } },
        ];
      }
      const stateTransitions =
        order.status === "PROCESSING"
          ? order.stateTransitions
          : [
              ...order.stateTransitions,
              {
                from: order.status,
                to: "PROCESSING" as const,
                at: now,
              },
            ];
      const update = {
        $set: {
          status: "PROCESSING" as const,
          processingLeaseUntil: new Date(now.getTime() + leaseMilliseconds),
          processingLeaseToken: token,
          updatedAt: now,
          stateTransitions,
        },
      };
      const result = await orders.updateOne(filter, update, { session });
      if (result.matchedCount !== 1) return null;
      return { order, token, previousStatus: order.status };
    });
  }

  private async settleSuccess(
    claim: ClaimedOrder,
    outcome: ProviderOutcome,
  ): Promise<void> {
    if (!providerOutcomeMatches(claim.order, outcome)) {
      await this.markReconciliationRequired(claim);
      return;
    }

    await this.database.transaction(async (session) => {
      const orders = this.database.collection<OrderDocument>("orders");
      const current = await orders.findOne(
        {
          _id: claim.order._id,
          status: "PROCESSING",
          processingLeaseToken: claim.token,
        },
        { session },
      );
      if (!current) return;

      if (current.type === "BUY") {
        await this.decreaseReserved(
          session,
          current.userId,
          "IRR",
          current.totalPrice,
        );
        await this.increaseAvailable(
          session,
          current.userId,
          "GOLD",
          current.amount,
        );
      } else {
        await this.decreaseReserved(
          session,
          current.userId,
          "GOLD",
          current.amount,
        );
        await this.increaseAvailable(
          session,
          current.userId,
          "IRR",
          current.totalPrice,
        );
      }

      await this.ledger.recordTransaction(session, {
        referenceType: "ORDER_SETTLEMENT",
        referenceId: current._id,
        description: `${current.type} order settled by mock provider`,
        entries: settlementEntries(current),
      });
      await this.transition(
        session,
        current,
        "SUCCEEDED",
        "PROVIDER_CONFIRMED_SUCCESS",
      );
    });
  }

  private async settleFailure(
    claim: ClaimedOrder,
    reason: string,
  ): Promise<void> {
    await this.database.transaction(async (session) => {
      const orders = this.database.collection<OrderDocument>("orders");
      const current = await orders.findOne(
        {
          _id: claim.order._id,
          status: "PROCESSING",
          processingLeaseToken: claim.token,
        },
        { session },
      );
      if (!current) return;
      const asset = current.type === "BUY" ? "IRR" : "GOLD";
      const amount =
        current.type === "BUY" ? current.totalPrice : current.amount;
      await this.decreaseReserved(session, current.userId, asset, amount);
      await this.increaseAvailable(session, current.userId, asset, amount);
      await this.ledger.recordTransaction(session, {
        referenceType: "ORDER_RELEASE",
        referenceId: current._id,
        description: `${current.type} order reservation released`,
        entries: releaseEntries(current),
      });
      await this.transition(session, current, "FAILED", reason);
    });
  }

  private async markUnknown(claim: ClaimedOrder): Promise<void> {
    await this.database.transaction(async (session) => {
      const order = await this.database
        .collection<OrderDocument>("orders")
        .findOne(
          {
            _id: claim.order._id,
            status: "PROCESSING",
            processingLeaseToken: claim.token,
          },
          { session },
        );
      if (!order) return;
      await this.transition(
        session,
        order,
        "UNKNOWN",
        "PROVIDER_OUTCOME_UNKNOWN_RESERVATION_RETAINED",
      );
    });
  }

  private async markReconciliationRequired(claim: ClaimedOrder): Promise<void> {
    await this.database.transaction(async (session) => {
      const order = await this.database
        .collection<OrderDocument>("orders")
        .findOne(
          {
            _id: claim.order._id,
            status: "PROCESSING",
            processingLeaseToken: claim.token,
          },
          { session },
        );
      if (!order) return;
      await this.transition(
        session,
        order,
        "RECONCILIATION_REQUIRED",
        "PROVIDER_RESPONSE_MISMATCH_RESERVATION_RETAINED",
      );
    });
  }

  private async transition(
    session: ClientSession,
    order: OrderDocument,
    status: OrderStatus,
    reason: string,
  ): Promise<void> {
    const now = new Date();
    const result = await this.database
      .collection<OrderDocument>("orders")
      .updateOne(
        {
          _id: order._id,
          status: "PROCESSING",
          processingLeaseToken: order.processingLeaseToken,
        },
        {
          $set: {
            status,
            failureReason: status === "FAILED" ? reason : null,
            processingLeaseUntil: null,
            processingLeaseToken: null,
            updatedAt: now,
            stateTransitions: [
              ...order.stateTransitions,
              {
                from: order.status,
                to: status,
                at: now,
                reason,
              },
            ],
          },
        },
        { session },
      );
    if (result.matchedCount !== 1)
      throw new Error("Order state changed before transition was persisted");
  }

  private async decreaseReserved(
    session: ClientSession,
    userId: string,
    asset: "IRR" | "GOLD",
    amount: Decimal128,
  ): Promise<void> {
    const result = await this.database
      .collection<PhaseOneWalletDocument>("wallets")
      .updateOne(
        { userId, asset, reservedBalance: { $gte: amount } },
        {
          $inc: {
            reservedBalance: negative(amount),
          },
          $set: { updatedAt: new Date() },
        },
        { session },
      );
    if (result.matchedCount !== 1)
      throw new ApiError("ORDER_RESERVATION_MISMATCH", 409);
  }

  private async increaseAvailable(
    session: ClientSession,
    userId: string,
    asset: "IRR" | "GOLD",
    amount: Decimal128,
  ): Promise<void> {
    const result = await this.database
      .collection<PhaseOneWalletDocument>("wallets")
      .updateOne(
        { userId, asset },
        {
          $inc: { availableBalance: amount },
          $set: { updatedAt: new Date() },
        },
        { session },
      );
    if (result.matchedCount !== 1)
      throw new ApiError("ORDER_WALLET_NOT_FOUND", 409);
  }

  private logRecoveryFailure(error: unknown): void {
    this.logger.error(
      JSON.stringify({
        event: "order_recovery_failed",
        errorClass:
          error instanceof Error ? error.constructor.name : "UnknownError",
      }),
    );
  }
}

export type OrderOutput = {
  orderId: string;
  userId: string;
  type: OrderType;
  asset: "GOLD";
  status: OrderStatus;
  goldAmount: string;
  pricePerGramIrr: string;
  totalPriceIrr: string;
  roundingDustIrr: string;
  failureReason: string | null;
  stateTransitions: OrderDocument["stateTransitions"];
  createdAt: Date;
  updatedAt: Date;
};

function isTerminal(status: OrderStatus): boolean {
  return (
    status === "SUCCEEDED" ||
    status === "FAILED" ||
    status === "RECONCILIATION_REQUIRED"
  );
}

function negative(amount: Decimal128): Decimal128 {
  return Decimal128.fromString(`-${amount.toString()}`);
}

export function reserveEntries(
  order: OrderDocument,
): CanonicalLedgerEntryInput[] {
  const asset = order.type === "BUY" ? "IRR" : "GOLD";
  const amount = order.type === "BUY" ? order.totalPrice : order.amount;
  return [
    {
      userId: order.userId,
      asset,
      account: "USER_WALLET_AVAILABLE" as const,
      entryType: "DEBIT" as const,
      amount: normalizedDecimal(amount),
    },
    {
      userId: order.userId,
      asset,
      account: "USER_WALLET_RESERVED" as const,
      entryType: "CREDIT" as const,
      amount: normalizedDecimal(amount),
    },
  ];
}

export function releaseEntries(
  order: OrderDocument,
): CanonicalLedgerEntryInput[] {
  const asset = order.type === "BUY" ? "IRR" : "GOLD";
  const amount = order.type === "BUY" ? order.totalPrice : order.amount;
  return [
    {
      userId: order.userId,
      asset,
      account: "USER_WALLET_RESERVED" as const,
      entryType: "DEBIT" as const,
      amount: normalizedDecimal(amount),
    },
    {
      userId: order.userId,
      asset,
      account: "USER_WALLET_AVAILABLE" as const,
      entryType: "CREDIT" as const,
      amount: normalizedDecimal(amount),
    },
  ];
}

export function settlementEntries(
  order: OrderDocument,
): CanonicalLedgerEntryInput[] {
  if (order.type === "BUY")
    return [
      {
        userId: order.userId,
        asset: "IRR" as const,
        account: "USER_WALLET_RESERVED" as const,
        entryType: "DEBIT" as const,
        amount: normalizedDecimal(order.totalPrice),
      },
      {
        userId: order.userId,
        asset: "IRR" as const,
        account: "EXTERNAL_PROVIDER" as const,
        entryType: "CREDIT" as const,
        amount: normalizedDecimal(order.totalPrice),
      },
      {
        userId: order.userId,
        asset: "GOLD" as const,
        account: "EXTERNAL_PROVIDER" as const,
        entryType: "DEBIT" as const,
        amount: normalizedDecimal(order.amount),
      },
      {
        userId: order.userId,
        asset: "GOLD" as const,
        account: "USER_WALLET_AVAILABLE" as const,
        entryType: "CREDIT" as const,
        amount: normalizedDecimal(order.amount),
      },
    ];
  return [
    {
      userId: order.userId,
      asset: "GOLD" as const,
      account: "USER_WALLET_RESERVED" as const,
      entryType: "DEBIT" as const,
      amount: normalizedDecimal(order.amount),
    },
    {
      userId: order.userId,
      asset: "GOLD" as const,
      account: "EXTERNAL_PROVIDER" as const,
      entryType: "CREDIT" as const,
      amount: normalizedDecimal(order.amount),
    },
    {
      userId: order.userId,
      asset: "IRR" as const,
      account: "EXTERNAL_PROVIDER" as const,
      entryType: "DEBIT" as const,
      amount: normalizedDecimal(order.totalPrice),
    },
    {
      userId: order.userId,
      asset: "IRR" as const,
      account: "USER_WALLET_AVAILABLE" as const,
      entryType: "CREDIT" as const,
      amount: normalizedDecimal(order.totalPrice),
    },
  ];
}

export function providerRequest(
  order: Pick<OrderDocument, "type" | "amount" | "price" | "totalPrice">,
): ProviderExecutionRequest {
  return {
    type: order.type,
    amount: normalizedDecimal(order.amount),
    price: normalizedDecimal(order.price),
    totalPrice: normalizedDecimal(order.totalPrice),
  };
}

function providerOutcomeMatches(
  order: OrderDocument,
  outcome: ProviderOutcome,
): boolean {
  return (
    outcome.orderId === order._id &&
    outcome.status === "EXECUTED" &&
    compareDecimals(
      parseExactDecimal(outcome.executedAmount.toString()),
      parseExactDecimal(order.amount.toString()),
    ) === 0 &&
    compareDecimals(
      parseExactDecimal(outcome.price.toString()),
      parseExactDecimal(order.price.toString()),
    ) === 0 &&
    compareDecimals(
      parseExactDecimal(outcome.totalPrice.toString()),
      parseExactDecimal(order.totalPrice.toString()),
    ) === 0
  );
}

function normalizedDecimal(value: Decimal128): string {
  return decimalToString(parseExactDecimal(value.toString()));
}

function toOrderOutput(order: OrderDocument): OrderOutput {
  return {
    orderId: order._id,
    userId: order.userId,
    type: order.type,
    asset: "GOLD",
    status: order.status,
    goldAmount: normalizedDecimal(order.amount),
    pricePerGramIrr: normalizedDecimal(order.price),
    totalPriceIrr: normalizedDecimal(order.totalPrice),
    roundingDustIrr: order.roundingDustIrr ?? "0",
    failureReason: order.failureReason ?? null,
    stateTransitions: order.stateTransitions,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}
