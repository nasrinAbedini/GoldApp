import {
  addDecimals,
  compareDecimals,
  decimalToString,
  parseExactDecimal,
  subtractDecimals,
} from "../src/reconciliation/exact-decimal";

describe("reconciliation exact decimal arithmetic", () => {
  it("parses Decimal128 scientific notation without precision loss", () => {
    expect(decimalToString(parseExactDecimal("1E-34"))).toBe(
      `0.${"0".repeat(33)}1`,
    );
    expect(decimalToString(parseExactDecimal("1.25E+3"))).toBe("1250");
  });

  it("adds and compares values with different scales exactly", () => {
    const sum = addDecimals(
      parseExactDecimal("0.1"),
      parseExactDecimal("0.2000000000000000000000000000000001"),
    );

    expect(decimalToString(sum)).toBe("0.3000000000000000000000000000000001");
    expect(compareDecimals(sum, parseExactDecimal("0.3"))).toBeGreaterThan(0);
  });

  it("keeps sub-micro discrepancies exact and formats negative results", () => {
    const difference = subtractDecimals(
      parseExactDecimal("0.1234567890123456789012345678901235"),
      parseExactDecimal("0.1234567890123456789012345678901234"),
    );

    expect(decimalToString(difference)).toBe(
      "0.0000000000000000000000000000000001",
    );
    expect(
      decimalToString(
        subtractDecimals(parseExactDecimal("0"), parseExactDecimal("1E-34")),
      ),
    ).toBe("-0.0000000000000000000000000000000001");
  });
});
