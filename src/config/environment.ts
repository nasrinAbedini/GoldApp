import { parseInitialUsers } from "./initial-users";

export type Environment = Record<string, string | undefined>;

export function validateEnvironment(environment: Environment): Environment {
  const mongoUri = environment.MONGODB_URI;
  if (!mongoUri) throw new Error("MONGODB_URI is required");
  let parsed: URL;
  try {
    parsed = new URL(mongoUri);
  } catch {
    throw new Error(
      "Invalid MONGODB_URI configuration: expected a MongoDB connection URI",
    );
  }
  if (!["mongodb:", "mongodb+srv:"].includes(parsed.protocol))
    throw new Error(
      "Invalid MONGODB_URI configuration: expected a MongoDB connection URI",
    );
  if (!parsed.pathname.replace(/^\//, "") && !environment.MONGODB_DATABASE)
    throw new Error(
      "MONGODB_URI must include a database name or MONGODB_DATABASE must be set",
    );
  if (environment.INITIAL_USERS !== undefined)
    parseInitialUsers(environment.INITIAL_USERS);
  return { ...environment, MONGODB_URI: mongoUri };
}
