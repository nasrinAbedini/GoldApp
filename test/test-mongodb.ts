export function requireTestMongoUri(): string {
  const testUri = process.env.MONGODB_TEST_URI;
  if (!testUri)
    throw new Error(
      "MONGODB_TEST_URI is required; run database tests with the Docker test-runner service",
    );

  let parsed: URL;
  try {
    parsed = new URL(testUri);
  } catch {
    throw new Error("MONGODB_TEST_URI must be a valid MongoDB URI");
  }

  if (
    parsed.protocol !== "mongodb:" ||
    parsed.hostname !== "mongo-test" ||
    parsed.port !== "27017" ||
    parsed.pathname !== "/bezix_wallet_test" ||
    parsed.searchParams.get("replicaSet") !== "rs0"
  ) {
    throw new Error(
      "MONGODB_TEST_URI must target mongo-test:27017/bezix_wallet_test with replicaSet=rs0",
    );
  }

  const appUri = process.env.MONGODB_URI;
  if (appUri) {
    let app: URL | undefined;
    try {
      app = new URL(appUri);
    } catch {
      app = undefined;
    }
    if (app?.hostname === parsed.hostname && app.pathname === parsed.pathname)
      throw new Error(
        "MONGODB_URI and MONGODB_TEST_URI must not target the same database",
      );
  }

  return testUri;
}
