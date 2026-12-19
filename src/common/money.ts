import { BadRequestException } from "@nestjs/common";
import { Decimal128 } from "mongodb";
export function amount(value: string, currency: string): string {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)(\.\d{1,6})?$/.test(value))
    throw new BadRequestException({
      code: "INVALID_AMOUNT",
      message:
        "Amount must be a positive decimal string with at most six fractional digits",
    });
  try {
    Decimal128.fromString(value);
  } catch {
    throw new BadRequestException({
      code: "INVALID_AMOUNT",
      message: "Amount is outside the supported Decimal128 range",
    });
  }
  if (currency === "IRR" && value.includes("."))
    throw new BadRequestException({
      code: "INVALID_AMOUNT",
      message: "IRR amount must be an integer",
    });
  if (
    !["IRR", "USDT"].includes(currency) ||
    (BigInt(value.split(".")[0]) === 0n && /^0(?:\.0+)?$/.test(value))
  )
    throw new BadRequestException({
      code: "INVALID_AMOUNT",
      message: "Amount must be positive and currency supported",
    });
  return value;
}
export function toUnits(value: string): bigint {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)(?:\.\d{1,6})?$/.test(value))
    throw new TypeError(
      "Amount must be a non-negative decimal with at most six fractional digits",
    );
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
}
export function decimal128ToUnits(value: Decimal128): bigint {
  const match = /^(\d+)(?:\.(\d+))?(?:E([+-]?\d+))?$/i.exec(value.toString());
  if (!match)
    throw new TypeError(
      "Amount must be a non-negative Decimal128 with at most six fractional digits",
    );
  let coefficient = BigInt(`${match[1]}${match[2] ?? ""}`);
  if (coefficient === 0n) return 0n;

  let scale = (match[2]?.length ?? 0) - Number(match[3] ?? 0);
  if (scale > 6) {
    const excessScale = scale - 6;
    const divisor = 10n ** BigInt(excessScale);
    if (coefficient % divisor !== 0n)
      throw new TypeError(
        "Amount must be a non-negative Decimal128 with at most six fractional digits",
      );
    coefficient /= divisor;
    scale = 6;
  }
  if (scale < 0) {
    coefficient *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return coefficient * 10n ** BigInt(6 - scale);
}
export function unitsToAmount(value: bigint): string {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  const whole = absolute / 1_000_000n;
  const fractional = (absolute % 1_000_000n)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fractional ? `.${fractional}` : ""}`;
}
export function normalizeAmount(value: string): string {
  const [whole, fraction = ""] = value.split(".");
  return `${whole}.${fraction.padEnd(6, "0")}`;
}
export function tomanToRial(value: string): string {
  return (parseIntegerAmount(value, "Toman") * 10n).toString();
}
export function rialToToman(value: string): string {
  const rial = parseIntegerAmount(value, "Rial");
  if (rial % 10n !== 0n)
    throw new RangeError("Rial amount cannot be represented as whole Toman");
  return (rial / 10n).toString();
}
function parseIntegerAmount(value: string, unit: string): bigint {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value))
    throw new TypeError(`${unit} amount must be a non-negative integer string`);
  return BigInt(value);
}
export function hashRequest(value: unknown): string {
  return require("node:crypto")
    .createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex");
}
