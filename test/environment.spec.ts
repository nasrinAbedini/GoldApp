import { validateEnvironment } from "../src/config/environment";

describe("environment validation", () => {
  it("requires a Mongo database name", () => {
    expect(() =>
      validateEnvironment({
        MONGODB_URI: "mongodb://localhost:27017/?replicaSet=rs0",
      }),
    ).toThrow("MONGODB_URI must include a database name");
  });
});
