import { HttpException, Injectable } from "@nestjs/common";
import { MongoServerError } from "mongodb";
import type { Collection } from "mongodb";
import { mongo } from "mongoose";
import { ApiError } from "../common/errors";
import { hashRequest } from "../common/money";
import { MongoDatabase } from "../database/database.module";
import { IdempotencyDocument } from "../database/documents";

type StoredHttpError = {
  __idempotencyError: {
    status: number;
    response: string | Record<string, unknown>;
  };
};

@Injectable()
export class IdempotencyService {
  constructor(private readonly database: MongoDatabase) {}

  async run<T>(
    scope: string,
    key: string | undefined,
    request: unknown,
    operation: (session: import("mongodb").ClientSession) => Promise<T>,
  ): Promise<T> {
    if (!key) throw new ApiError("IDEMPOTENCY_KEY_REQUIRED", 400);
    if (key.length > 255) throw new ApiError("IDEMPOTENCY_KEY_INVALID", 400);
    const digest = hashRequest(request);
    const collection =
      this.database.collection<IdempotencyDocument>("idempotency_keys");

    try {
      return await this.database.transaction(async (session) => {
        const existing = await collection.findOne({ scope, key }, { session });
        if (existing) return resolveExisting<T>(existing, digest);

        const now = new Date();
        const id = require("node:crypto").randomUUID();
        await collection.insertOne(
          {
            _id: id,
            scope,
            key,
            request_hash: digest,
            response: null,
            status: "IN_PROGRESS",
            created_at: now,
          },
          { session },
        );

        const result = await operation(session);
        const response = serializeResponse(result);
        const updated = await collection.updateOne(
          { _id: id, request_hash: digest, status: "IN_PROGRESS" },
          { $set: { response, status: "SUCCEEDED" } },
          { session },
        );
        if (updated.matchedCount !== 1)
          throw new Error("Idempotency claim changed before completion");
        return result;
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        const existing = await collection.findOne({ scope, key });
        if (existing?.status === "IN_PROGRESS") {
          const completed = await waitForInProgressRecord(
            collection,
            scope,
            key,
            30_000,
          );
          if (completed) return resolveExisting<T>(completed, digest);
        }
        if (existing) return resolveExisting<T>(existing, digest);
        throw error;
      }

      if (!(error instanceof HttpException)) throw error;

      const failedAt = new Date();
      const failedRecord: IdempotencyDocument = {
        _id: require("node:crypto").randomUUID(),
        scope,
        key,
        request_hash: digest,
        response: {
          __idempotencyError: {
            status: error.getStatus(),
            response: toStoredHttpResponse(error.getResponse()),
          },
        } satisfies StoredHttpError,
        status: "FAILED",
        created_at: failedAt,
      };
      try {
        await collection.updateOne(
          { scope, key },
          { $setOnInsert: failedRecord },
          { upsert: true },
        );
      } catch (persistError) {
        if (!isDuplicateKeyError(persistError)) throw persistError;
      }

      const existing = await collection.findOne({ scope, key });
      if (!existing)
        throw new Error("Failed idempotency result could not be persisted");
      return resolveExisting<T>(existing, digest);
    }
  }
}

function resolveExisting<T>(row: IdempotencyDocument, digest: string): T {
  if (row.request_hash !== digest)
    throw new ApiError("IDEMPOTENCY_KEY_REUSED", 422);

  if (row.status === "IN_PROGRESS")
    throw new ApiError("IDEMPOTENCY_IN_PROGRESS", 409);

  const saved = row.response;
  if (isStoredHttpError(saved))
    throw new HttpException(
      saved.__idempotencyError.response,
      saved.__idempotencyError.status,
    );

  if (row.status === "FAILED")
    throw new Error("Failed idempotency record has no stored HTTP error");

  return saved as T;
}

function serializeResponse(value: unknown): unknown {
  const json = JSON.stringify(value);
  if (json === undefined)
    throw new Error(
      "Idempotent operation returned a non-serializable response",
    );
  return JSON.parse(json) as unknown;
}

function isStoredHttpError(value: unknown): value is StoredHttpError {
  if (typeof value !== "object" || value === null) return false;
  if (!("__idempotencyError" in value)) return false;
  const detail = value.__idempotencyError;
  return (
    typeof detail === "object" &&
    detail !== null &&
    "status" in detail &&
    typeof detail.status === "number" &&
    "response" in detail &&
    isHttpResponse(detail.response)
  );
}

function isHttpResponse(
  value: unknown,
): value is string | Record<string, unknown> {
  return (
    typeof value === "string" ||
    (typeof value === "object" && value !== null && !Array.isArray(value))
  );
}

async function waitForInProgressRecord(
  collection: Collection<IdempotencyDocument>,
  scope: string,
  key: string,
  timeoutMs: number,
): Promise<IdempotencyDocument | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const existing =
      await collection.findOne<IdempotencyDocument>({ scope, key });
    if (existing && existing.status !== "IN_PROGRESS") return existing;
  }
  return null;
}

function toStoredHttpResponse(
  value: string | object,
): string | Record<string, unknown> {
  if (typeof value === "string") return value;
  if (value === null || Array.isArray(value) || typeof value !== "object")
    throw new Error("HTTP exception response cannot be stored for idempotency");
  const json = JSON.stringify(value);
  if (json === undefined)
    throw new Error("HTTP exception response cannot be stored for idempotency");
  const serialized: unknown = JSON.parse(json);
  if (!isHttpResponse(serialized) || typeof serialized === "string")
    throw new Error("HTTP exception response must be a JSON object");
  return serialized;
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    ((error instanceof MongoServerError ||
      error instanceof mongo.MongoServerError) &&
      error.code === 11000) ||
    (typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === 11000)
  );
}
