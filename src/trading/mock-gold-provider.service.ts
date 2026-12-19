import { Injectable } from "@nestjs/common";
import { Decimal128 } from "mongodb";
import { hashRequest } from "../common/money";
import { MongoDatabase } from "../database/database.module";
import {
  MockProviderOrderDocument,
  MockProviderStatus,
  OrderType,
} from "../database/documents";

export type MockProviderScenario =
  "SUCCESS" | "REJECTION" | "SUCCESS_NO_RESPONSE" | "CONNECTION_FAILURE";

export type ProviderExecutionRequest = {
  type: OrderType;
  amount: string;
  price: string;
  totalPrice: string;
};

export type ProviderOutcome = {
  orderId: string;
  status: MockProviderStatus;
  executedAmount: Decimal128;
  price: Decimal128;
  totalPrice: Decimal128;
};
export type ProviderInquiry =
  | { status: "NOT_FOUND" }
  | { status: "EXECUTED"; outcome: ProviderOutcome }
  | { status: "REJECTED"; reason: string };

export class ProviderDefinitiveRejection extends Error {
  constructor(
    readonly orderId: string,
    readonly reason: string,
  ) {
    super(reason);
  }
}

export class ProviderConnectionFailure extends Error {
  constructor(readonly orderId: string) {
    super("Provider connection failed before execution");
  }
}

export class ProviderOutcomeUnknown extends Error {
  constructor(readonly orderId: string) {
    super("Provider execution succeeded but its response was not received");
  }
}

@Injectable()
export class MockGoldProvider {
  private nextScenario: MockProviderScenario = "SUCCESS";

  constructor(private readonly database: MongoDatabase) {}

  setNextScenario(scenario: MockProviderScenario): void {
    this.nextScenario = scenario;
  }

  async execute(
    orderId: string,
    request: ProviderExecutionRequest,
  ): Promise<ProviderOutcome> {
    const requestHash = hashRequest(request);
    const collection = this.database.collection<MockProviderOrderDocument>(
      "mock_provider_orders",
    );
    const existing = await collection.findOne({ _id: orderId });
    if (existing) return this.resolveExisting(existing, requestHash);

    const scenario = this.nextScenario;
    this.nextScenario = "SUCCESS";
    if (scenario === "CONNECTION_FAILURE")
      throw new ProviderConnectionFailure(orderId);

    const now = new Date();
    const successful =
      scenario === "SUCCESS" || scenario === "SUCCESS_NO_RESPONSE";
    const response = successful
      ? {
          orderId,
          status: "EXECUTED" as const,
          executedAmount: Decimal128.fromString(request.amount),
          price: Decimal128.fromString(request.price),
          totalPrice: Decimal128.fromString(request.totalPrice),
        }
      : null;
    const record: MockProviderOrderDocument = {
      _id: orderId,
      orderId,
      requestHash,
      status: successful ? "EXECUTED" : "REJECTED",
      response,
      rejectionReason: successful ? null : "MOCK_DEFINITIVE_REJECTION",
      createdAt: now,
      updatedAt: now,
    };

    try {
      await collection.insertOne(record);
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      const raced = await collection.findOne({ _id: orderId });
      if (!raced) throw error;
      return this.resolveExisting(raced, requestHash);
    }

    if (record.status === "REJECTED")
      throw new ProviderDefinitiveRejection(orderId, record.rejectionReason!);
    if (scenario === "SUCCESS_NO_RESPONSE")
      throw new ProviderOutcomeUnknown(orderId);
    return response!;
  }

  async inquire(orderId: string): Promise<ProviderInquiry> {
    const record = await this.database
      .collection<MockProviderOrderDocument>("mock_provider_orders")
      .findOne({ _id: orderId });
    if (!record) return { status: "NOT_FOUND" };
    if (record.status === "REJECTED")
      return {
        status: "REJECTED",
        reason: record.rejectionReason ?? "MOCK_DEFINITIVE_REJECTION",
      };
    if (!record.response)
      throw new Error("Executed provider order has no persisted response");
    return { status: "EXECUTED", outcome: record.response };
  }

  private resolveExisting(
    record: MockProviderOrderDocument,
    requestHash: string,
  ): ProviderOutcome {
    if (record.requestHash !== requestHash)
      throw new Error("Provider order ID was reused with a different request");
    if (record.status === "REJECTED")
      throw new ProviderDefinitiveRejection(
        record.orderId,
        record.rejectionReason ?? "MOCK_DEFINITIVE_REJECTION",
      );
    if (!record.response)
      throw new Error("Executed provider order has no persisted response");
    return record.response;
  }
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === 11000
  );
}
