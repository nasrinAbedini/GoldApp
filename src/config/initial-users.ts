import { Decimal128 } from "mongodb";

export type InitialUser = {
  userId: string;
  name: string;
  irrBalance: string;
  goldBalance: string;
};

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const decimalPattern = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;

export function validateNonNegativeDecimal(value: unknown, field: string) {
  if (typeof value !== "string" || !decimalPattern.test(value))
    throw new Error(`${field} must be a non-negative decimal string`);
  try {
    Decimal128.fromString(value);
  } catch {
    throw new Error(`${field} is outside the supported Decimal128 range`);
  }
  return value;
}

export function parseInitialUsers(raw: string | undefined): InitialUser[] {
  if (!raw)
    throw new Error("INITIAL_USERS must be configured for seed execution");

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("INITIAL_USERS must be valid JSON");
  }
  if (!Array.isArray(parsed) || parsed.length === 0)
    throw new Error("INITIAL_USERS must be a non-empty JSON array");

  const seen = new Set<string>();
  return parsed.map((item, index) => {
    const position = `INITIAL_USERS[${index}]`;
    if (item == null || typeof item !== "object" || Array.isArray(item))
      throw new Error(`${position} must be an object`);
    const entry = item as Record<string, unknown>;
    if (typeof entry.userId !== "string" || !uuidPattern.test(entry.userId))
      throw new Error(`${position}.userId must be a UUID`);
    if (seen.has(entry.userId))
      throw new Error(`${position}.userId must be unique`);
    seen.add(entry.userId);
    if (
      typeof entry.name !== "string" ||
      entry.name.trim().length === 0 ||
      entry.name.trim().length > 120
    )
      throw new Error(`${position}.name must contain 1 to 120 characters`);

    return {
      userId: entry.userId,
      name: entry.name.trim(),
      irrBalance: validateNonNegativeDecimal(
        entry.irrBalance,
        `${position}.irrBalance`,
      ),
      goldBalance: validateNonNegativeDecimal(
        entry.goldBalance,
        `${position}.goldBalance`,
      ),
    };
  });
}
