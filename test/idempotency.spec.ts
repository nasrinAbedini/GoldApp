import { BadRequestException } from "@nestjs/common";
import { IdempotencyService } from "../src/idempotency/idempotency.service";
import { IdempotencyDocument } from "../src/database/documents";
import { MongoDatabase } from "../src/database/database.module";
import { hashRequest } from "../src/common/money";

type Filter = Record<string, unknown>;
type Update = {
  $set?: Record<string, unknown>;
  $setOnInsert?: Record<string, unknown>;
};

class InMemoryIdempotencyDatabase {
  records = new Map<string, IdempotencyDocument>();
  private queue = Promise.resolve();

  collection() {
    return {
      findOne: async (filter: Filter) => {
        const row = this.findRecord(filter);
        return row ? structuredClone(row) : null;
      },
      insertOne: async (document: IdempotencyDocument) => {
        const key = this.recordKey(document);
        if (this.records.has(key)) {
          const error = new Error("duplicate key") as Error & { code: number };
          error.code = 11000;
          throw error;
        }
        this.records.set(key, structuredClone(document));
        return { acknowledged: true };
      },
      updateOne: async (
        filter: Filter,
        update: Update,
        options?: { upsert?: boolean },
      ) => {
        const key =
          this.findRecordKey(filter) ??
          (options?.upsert ? this.recordKey(filter) : undefined);
        const existing = key ? this.records.get(key) : undefined;
        if (key && !existing && options?.upsert && update.$setOnInsert) {
          this.records.set(
            key,
            structuredClone(
              update.$setOnInsert as unknown as IdempotencyDocument,
            ),
          );
          return { matchedCount: 0, upsertedCount: 1 };
        }
        if (!existing) return { matchedCount: 0, upsertedCount: 0 };
        if (update.$set) Object.assign(existing, update.$set);
        return { matchedCount: 1, upsertedCount: 0 };
      },
    };
  }

  async transaction<T>(operation: (session: object) => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.queue;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    const snapshot = structuredClone(this.records);
    try {
      return await operation({ inTransaction: () => true });
    } catch (error) {
      this.records = snapshot;
      throw error;
    } finally {
      release();
    }
  }

  private recordKey(value: Filter) {
    return `${String(value.scope)}|${String(value.key)}`;
  }

  private findRecordKey(filter: Filter) {
    for (const [key, record] of this.records) {
      if (
        ("scope" in filter && record.scope !== filter.scope) ||
        ("key" in filter && record.key !== filter.key) ||
        ("_id" in filter && record._id !== filter._id) ||
        ("request_hash" in filter &&
          record.request_hash !== filter.request_hash) ||
        ("status" in filter && record.status !== filter.status)
      )
        continue;
      return key;
    }
    return undefined;
  }

  private findRecord(filter: Filter) {
    const key = this.findRecordKey(filter);
    return key ? this.records.get(key) : undefined;
  }
}

describe("IdempotencyService", () => {
  let memory: InMemoryIdempotencyDatabase;
  let service: IdempotencyService;

  beforeEach(() => {
    memory = new InMemoryIdempotencyDatabase();
    service = new IdempotencyService(memory as unknown as MongoDatabase);
  });

  it("runs a concurrent duplicate only once and replays its result", async () => {
    let calls = 0;
    const operation = async () => {
      calls += 1;
      return { resultId: "result-1" };
    };

    await expect(
      Promise.all([
        service.run("scope", "key", { amount: "10" }, operation),
        service.run("scope", "key", { amount: "10" }, operation),
      ]),
    ).resolves.toEqual([{ resultId: "result-1" }, { resultId: "result-1" }]);
    expect(calls).toBe(1);
    expect([...memory.records.values()][0].status).toBe("SUCCEEDED");
  });

  it("rejects reuse of a key with a different request payload", async () => {
    await service.run("scope", "key", { amount: "10" }, async () => "done");

    await expect(
      service.run("scope", "key", { amount: "11" }, async () => "incorrect"),
    ).rejects.toMatchObject({
      response: { code: "IDEMPOTENCY_KEY_REUSED" },
    });
    expect([...memory.records.values()]).toHaveLength(1);
  });

  it("rejects idempotency keys over 255 characters before database access", async () => {
    await expect(
      service.run("scope", "k".repeat(256), {}, async () => "not-run"),
    ).rejects.toMatchObject({
      response: { code: "IDEMPOTENCY_KEY_INVALID" },
    });
    expect(memory.records.size).toBe(0);
  });

  it("rejects a missing idempotency key before database access", async () => {
    await expect(
      service.run("scope", undefined, {}, async () => "not-run"),
    ).rejects.toMatchObject({
      response: { code: "IDEMPOTENCY_KEY_REQUIRED" },
    });
    expect(memory.records.size).toBe(0);
  });

  it("replays legacy COMPLETED records for compatibility", async () => {
    const request = { amount: "10" };
    memory.records.set("scope|key", {
      _id: "legacy-id",
      scope: "scope",
      key: "key",
      request_hash: hashRequest(request),
      response: "legacy-result",
      status: "COMPLETED",
      created_at: new Date(),
    });

    await expect(
      service.run("scope", "key", request, async () => "must-not-run"),
    ).resolves.toBe("legacy-result");
  });

  it("rejects an existing in-progress key without running the operation", async () => {
    const request = { amount: "10" };
    memory.records.set("scope|key", {
      _id: "in-progress-id",
      scope: "scope",
      key: "key",
      request_hash: hashRequest(request),
      response: null,
      status: "IN_PROGRESS",
      created_at: new Date(),
    });
    const operation = jest.fn(async () => "must-not-run");

    await expect(
      service.run("scope", "key", request, operation),
    ).rejects.toMatchObject({
      response: { code: "IDEMPOTENCY_IN_PROGRESS" },
    });
    expect(operation).not.toHaveBeenCalled();
  });


  it("allows retry after an unexpected failure rolls back the claim", async () => {
    await expect(
      service.run("scope", "key", { amount: "10" }, async () => {
        throw new Error("temporary failure");
      }),
    ).rejects.toThrow("temporary failure");

    await expect(
      service.run("scope", "key", { amount: "10" }, async () => "recovered"),
    ).resolves.toBe("recovered");
    expect([...memory.records.values()][0].status).toBe("SUCCEEDED");
  });

  it("stores terminal HTTP failures and replays them without re-execution", async () => {
    const operation = jest.fn(async () => {
      throw new BadRequestException({
        code: "BUSINESS_REJECTION",
        message: "Rejected",
      });
    });

    await expect(
      service.run("scope", "key", { amount: "10" }, operation),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      service.run("scope", "key", { amount: "10" }, operation),
    ).rejects.toMatchObject({
      response: { code: "BUSINESS_REJECTION", message: "Rejected" },
    });
    expect(operation).toHaveBeenCalledTimes(1);
    expect([...memory.records.values()][0].status).toBe("FAILED");
  });

  it("rolls back the in-progress record when a non-HTTP operation fails", async () => {
    await expect(
      service.run("scope", "rollback", { amount: "10" }, async () => {
        throw new Error("abort transaction");
      }),
    ).rejects.toThrow("abort transaction");

    expect(memory.records.size).toBe(0);
  });
});
