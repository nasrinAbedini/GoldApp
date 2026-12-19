import { MongoDatabase } from "../src/database/database.module";
import { Document } from "mongodb";
import { requireTestMongoUri } from "./test-mongodb";

type ProbeDocument = Document & { _id: string; marker: string };

const testUri = requireTestMongoUri();

describe("MongoDB replica-set transaction infrastructure", () => {
  const collectionName = "phase0_transaction_probe";
  let database: MongoDatabase;
  let originalMongoUri: string | undefined;
  let originalDatabaseName: string | undefined;

  beforeAll(async () => {
    originalMongoUri = process.env.MONGODB_URI;
    originalDatabaseName = process.env.MONGODB_DATABASE;
    process.env.MONGODB_URI = testUri;
    delete process.env.MONGODB_DATABASE;

    database = new MongoDatabase();
    await database.onModuleInit();
    await database
      .collection<ProbeDocument>(collectionName)
      .createIndex({ marker: 1 });
  });

  beforeEach(async () => {
    await database.collection<ProbeDocument>(collectionName).deleteMany({});
  });

  afterAll(async () => {
    if (database) await database.onModuleDestroy();
    if (originalMongoUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = originalMongoUri;
    if (originalDatabaseName === undefined) delete process.env.MONGODB_DATABASE;
    else process.env.MONGODB_DATABASE = originalDatabaseName;
  });

  it("commits a write inside a MongoDB transaction", async () => {
    await database.transaction(async (session) => {
      await database
        .collection<ProbeDocument>(collectionName)
        .insertOne({ _id: "committed-write", marker: "commit" }, { session });
    });

    await expect(
      database
        .collection<ProbeDocument>(collectionName)
        .findOne({ _id: "committed-write" }),
    ).resolves.toMatchObject({ _id: "committed-write", marker: "commit" });
  });

  it("rolls back a write when the transaction callback fails", async () => {
    await expect(
      database.transaction(async (session) => {
        await database
          .collection<ProbeDocument>(collectionName)
          .insertOne(
            { _id: "rolled-back-write", marker: "rollback" },
            { session },
          );
        throw new Error("rollback probe");
      }),
    ).rejects.toThrow("rollback probe");

    await expect(
      database
        .collection<ProbeDocument>(collectionName)
        .findOne({ _id: "rolled-back-write" }),
    ).resolves.toBeNull();
  });

  it("reconnects through a fresh database module and preserves committed data", async () => {
    await database.collection<ProbeDocument>(collectionName).insertOne({
      _id: "restart-survives",
      marker: "committed-before-restart",
    });

    await database.onModuleDestroy();
    database = new MongoDatabase();
    await database.onModuleInit();
    await database.ping();

    await expect(
      database
        .collection<ProbeDocument>(collectionName)
        .findOne({ _id: "restart-survives" }),
    ).resolves.toMatchObject({
      _id: "restart-survives",
      marker: "committed-before-restart",
    });
  });
});
