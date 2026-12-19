import { ApiProperty } from "@nestjs/swagger";
import { Asset, Currency } from "../../../database/documents";

export class WalletLedgerItemOutput {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  transactionId!: string;

  @ApiProperty()
  accountCode!: string;

  @ApiProperty()
  referenceType!: string;

  @ApiProperty()
  referenceId!: string;

  @ApiProperty({ type: String, example: "1000.25" })
  amount!: string;

  @ApiProperty({ enum: ["IRR", "USDT", "GOLD"] })
  currency!: Currency | Asset;

  @ApiProperty({ enum: ["DEBIT", "CREDIT"] })
  entryType!: "DEBIT" | "CREDIT";

  @ApiProperty({ type: String, format: "date-time" })
  createdAt!: Date;

  @ApiProperty()
  description!: string;
}

export class WalletLedgerPageOutput {
  @ApiProperty({ type: [WalletLedgerItemOutput] })
  items!: WalletLedgerItemOutput[];

  @ApiProperty({ type: String, nullable: true })
  nextCursor!: string | null;
}
