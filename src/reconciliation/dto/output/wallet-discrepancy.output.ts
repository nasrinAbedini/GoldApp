import { ApiProperty } from "@nestjs/swagger";

export class WalletDiscrepancyOutput {
  @ApiProperty({ format: "uuid" }) userId!: string;
  @ApiProperty({ enum: ["IRR", "GOLD", "USDT"] })
  asset!: "IRR" | "GOLD" | "USDT";
  @ApiProperty({ enum: ["available", "reserved"] }) balanceType!:
    "available" | "reserved";
  @ApiProperty({ type: String, example: "120000" }) recordedBalance!: string;
  @ApiProperty({ type: String, example: "100000" }) calculatedBalance!: string;
  @ApiProperty({ type: String, example: "20000" }) difference!: string;

  @ApiProperty({
    enum: ["MISSING_OPENING_BALANCE"],
    required: false,
    description:
      "The canonical wallet has a positive available balance but no opening-balance credit in the ledger.",
  })
  reason?: "MISSING_OPENING_BALANCE";
}
