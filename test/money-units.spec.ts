import {
  amount,
  decimal128ToUnits,
  rialToToman,
  toUnits,
  tomanToRial,
} from "../src/common/money";
import { Decimal128 } from "mongodb";

describe("Toman and Rial unit conversion", () => {
  it("converts 100,000 Toman to 1,000,000 Rial and back exactly", () => {
    expect(tomanToRial("100000")).toBe("1000000");
    expect(rialToToman("1000000")).toBe("100000");
  });

  describe("legacy six-decimal conversion", () => {
    it("converts supported decimal amounts exactly", () => {
      expect(toUnits("1")).toBe(1_000_000n);
      expect(toUnits("1.234567")).toBe(1_234_567n);
      expect(toUnits("0.000001")).toBe(1n);
    });

    it.each(["1.1234567", "-1", "1e3", "01", ""])(
      "rejects an amount outside the fixed-scale contract: %s",
      (value) => expect(() => toUnits(value)).toThrow(TypeError),
    );

    it("converts exponent-form Decimal128 balances without floating-point arithmetic", () => {
      const balance = Decimal128.fromString(
        "10000000000000000000000000000000000",
      );
      expect(balance.toString()).toMatch(/[eE]/);
      expect(decimal128ToUnits(balance)).toBe(10n ** 34n * 1_000_000n);
    });

    it("rejects Decimal128 balances with more than six fractional digits", () => {
      expect(() =>
        decimal128ToUnits(Decimal128.fromString("0.0000001")),
      ).toThrow(TypeError);
    });
  });

  describe("legacy financial amount validation", () => {
    it("rejects amounts outside Decimal128 precision", () => {
      expect(() => amount("9".repeat(35), "USDT")).toThrow();
    });

    it("accepts a Decimal128-representable maximum precision amount", () => {
      expect(amount("9".repeat(34), "USDT")).toBe("9".repeat(34));
    });
  });

  it("uses exact integer arithmetic beyond JavaScript safe integer precision", () => {
    const toman = "90071992547409931234567890";
    const rial = "900719925474099312345678900";
    expect(tomanToRial(toman)).toBe(rial);
    expect(rialToToman(rial)).toBe(toman);
  });

  it.each(["-1", "1.5", "01", "1e3", ""])(
    "rejects unsupported Toman input %s",
    (value) => expect(() => tomanToRial(value)).toThrow(),
  );

  it.each(["-10", "1.5", "01", "1000001", ""])(
    "rejects unsupported Rial input %s",
    (value) => expect(() => rialToToman(value)).toThrow(),
  );
});
