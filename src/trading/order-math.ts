import { ApiError } from "../common/errors";
import {
  decimalToString,
  isPositiveDecimal,
  multiplyDecimals,
  parseExactDecimal,
  toExactDecimal128,
  type ExactDecimal,
} from "../common/exact-decimal";
import { GOLD_PRICE_PER_GRAM } from "./gold-price";

export const GOLD_QUANTITY_SCALE = 18;

export type CalculatedOrder = {
  goldAmount: string;
  pricePerGram: string;
  totalPriceIrr: string;
  roundingDustIrr: string;
};

export function calculateBuyOrder(goldAmountValue: string): CalculatedOrder {
  const goldAmount = positiveGoldAmount(goldAmountValue);
  const price = positiveDecimal(GOLD_PRICE_PER_GRAM, "INVALID_GOLD_PRICE");
  const totalPrice = multiplyDecimals(goldAmount, price);
  toExactDecimal128(totalPrice);

  return {
    goldAmount: decimalToString(goldAmount),
    pricePerGram: decimalToString(price),
    totalPriceIrr: decimalToString(totalPrice),
    roundingDustIrr: "0",
  };
}

export function calculateSellOrder(goldAmountValue: string): CalculatedOrder {
  const amount = positiveGoldAmount(goldAmountValue);
  const price = positiveDecimal(GOLD_PRICE_PER_GRAM, "INVALID_GOLD_PRICE");
  const totalPrice = multiplyDecimals(amount, price);
  toExactDecimal128(totalPrice);

  return {
    goldAmount: decimalToString(amount),
    pricePerGram: decimalToString(price),
    totalPriceIrr: decimalToString(totalPrice),
    roundingDustIrr: "0",
  };
}

function positiveGoldAmount(value: string): ExactDecimal {
  const amount = positiveDecimal(value, "INVALID_GOLD_AMOUNT");
  if (amount.scale > GOLD_QUANTITY_SCALE)
    throw new ApiError("GOLD_AMOUNT_SCALE_EXCEEDED", 400);
  return amount;
}

function positiveDecimal(value: string, code: string): ExactDecimal {
  if (
    typeof value !== "string" ||
    value.length > 128 ||
    !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)
  )
    throw new ApiError(code, 400);
  let parsed: ExactDecimal;
  try {
    parsed = parseExactDecimal(value);
    if (!isPositiveDecimal(parsed))
      throw new TypeError("Amount must be positive");
    toExactDecimal128(parsed);
  } catch {
    throw new ApiError(code, 400);
  }
  return parsed;
}
