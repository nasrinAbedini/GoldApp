import { requireTestMongoUri } from "./test-mongodb";

describe("test MongoDB URI validation", () => {
  const originalTestUri = process.env.MONGODB_TEST_URI;
  const originalAppUri = process.env.MONGODB_URI;

  afterEach(() => {
    if (originalTestUri === undefined) delete process.env.MONGODB_TEST_URI;
    else process.env.MONGODB_TEST_URI = originalTestUri;
    if (originalAppUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = originalAppUri;
  });

  it("requires the dedicated Docker test URI", () => {
    delete process.env.MONGODB_TEST_URI;
    delete process.env.MONGODB_URI;

    expect(() => requireTestMongoUri()).toThrow("MONGODB_TEST_URI is required");
  });

  it.each([
    "mongodb://mongo:27017/bezix_wallet_test?replicaSet=rs0",
    "mongodb://mongo-test:27017/bezix_wallet?replicaSet=rs0",
    "mongodb://mongo-test:27017/bezix_wallet_test?replicaSet=other",
  ])("rejects a URI outside the dedicated replica set: %s", (uri) => {
    process.env.MONGODB_TEST_URI = uri;
    delete process.env.MONGODB_URI;

    expect(() => requireTestMongoUri()).toThrow(
      "MONGODB_TEST_URI must target mongo-test:27017/bezix_wallet_test with replicaSet=rs0",
    );
  });

  it("accepts only the dedicated MongoDB test replica-set URI", () => {
    const uri = "mongodb://mongo-test:27017/bezix_wallet_test?replicaSet=rs0";
    process.env.MONGODB_TEST_URI = uri;
    delete process.env.MONGODB_URI;

    expect(requireTestMongoUri()).toBe(uri);
  });

  it("rejects an application URI targeting the same database", () => {
    process.env.MONGODB_TEST_URI =
      "mongodb://mongo-test:27017/bezix_wallet_test?replicaSet=rs0";
    process.env.MONGODB_URI =
      "mongodb://mongo-test:27017/bezix_wallet_test?replicaSet=rs0";

    expect(() => requireTestMongoUri()).toThrow(
      "MONGODB_URI and MONGODB_TEST_URI must not target the same database",
    );
  });
});
