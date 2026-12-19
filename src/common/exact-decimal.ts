import { Decimal128 } from "mongodb";

export type ExactDecimal = { coefficient: bigint; scale: number };

export function zeroDecimal(): ExactDecimal {
  return { coefficient: 0n, scale: 0 };
}

export function parseExactDecimal(value: string): ExactDecimal {
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(value);
  if (!match) throw new TypeError("Invalid decimal amount");
  const exponent = Number(match[4] ?? 0);
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 6144)
    throw new TypeError("Decimal exponent is outside the supported range");
  const fraction = match[3] ?? "";
  let coefficient = BigInt(`${match[1]}${match[2]}${fraction}`);
  let scale = fraction.length - exponent;
  if (scale < 0) {
    coefficient *= 10n ** BigInt(-scale);
    scale = 0;
  }
  return normalizeDecimal({ coefficient, scale });
}

export function addDecimals(
  left: ExactDecimal,
  right: ExactDecimal,
): ExactDecimal {
  const scale = Math.max(left.scale, right.scale);
  return normalizeDecimal({
    coefficient:
      left.coefficient * 10n ** BigInt(scale - left.scale) +
      right.coefficient * 10n ** BigInt(scale - right.scale),
    scale,
  });
}

export function negateDecimal(value: ExactDecimal): ExactDecimal {
  return { coefficient: -value.coefficient, scale: value.scale };
}

export function subtractDecimals(
  left: ExactDecimal,
  right: ExactDecimal,
): ExactDecimal {
  return addDecimals(left, negateDecimal(right));
}

export function multiplyDecimals(
  left: ExactDecimal,
  right: ExactDecimal,
): ExactDecimal {
  return normalizeDecimal({
    coefficient: left.coefficient * right.coefficient,
    scale: left.scale + right.scale,
  });
}

export function dividePositiveToScale(
  dividend: ExactDecimal,
  divisor: ExactDecimal,
  resultScale: number,
): ExactDecimal {
  if (
    dividend.coefficient <= 0n ||
    divisor.coefficient <= 0n ||
    !Number.isInteger(resultScale) ||
    resultScale < 0
  )
    throw new TypeError("Division requires positive values and a valid scale");

  const exponent = divisor.scale + resultScale - dividend.scale;
  const numerator =
    exponent >= 0
      ? dividend.coefficient * 10n ** BigInt(exponent)
      : dividend.coefficient;
  const denominator =
    exponent >= 0
      ? divisor.coefficient
      : divisor.coefficient * 10n ** BigInt(-exponent);

  return normalizeDecimal({
    coefficient: numerator / denominator,
    scale: resultScale,
  });
}

export function compareDecimals(left: ExactDecimal, right: ExactDecimal) {
  const difference = subtractDecimals(left, right).coefficient;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

export function decimalToString(value: ExactDecimal): string {
  const normalized = normalizeDecimal(value);
  const negative = normalized.coefficient < 0n;
  const digits = (negative ? -normalized.coefficient : normalized.coefficient)
    .toString()
    .padStart(normalized.scale + 1, "0");
  if (normalized.scale === 0) return `${negative ? "-" : ""}${digits}`;
  const splitAt = digits.length - normalized.scale;
  return `${negative ? "-" : ""}${digits.slice(0, splitAt)}.${digits.slice(splitAt)}`;
}

export function toExactDecimal128(value: ExactDecimal): Decimal128 {
  const text = decimalToString(value);
  let decimal: Decimal128;
  try {
    decimal = Decimal128.fromString(text);
  } catch {
    throw new TypeError("Amount is outside the supported Decimal128 range");
  }
  if (compareDecimals(parseExactDecimal(decimal.toString()), value) !== 0)
    throw new TypeError("Amount cannot be represented exactly as Decimal128");
  return decimal;
}

export function isPositiveDecimal(value: ExactDecimal): boolean {
  return value.coefficient > 0n;
}

function normalizeDecimal(value: ExactDecimal): ExactDecimal {
  let { coefficient, scale } = value;
  while (scale > 0 && coefficient % 10n === 0n) {
    coefficient /= 10n;
    scale -= 1;
  }
  return { coefficient, scale };
}
