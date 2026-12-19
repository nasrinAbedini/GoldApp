import { ApiProperty } from "@nestjs/swagger";
import { Asset } from "../../../database/documents";

export class WalletOutput {
  @ApiProperty()
  id!: string;

  @ApiProperty({ format: "uuid" })
  userId!: string;

  @ApiProperty({ enum: ["IRR", "GOLD"] })
  asset!: Asset;

  @ApiProperty({ type: String, example: "1000.25" })
  availableBalance!: string;

  @ApiProperty({ type: String, example: "0" })
  reservedBalance!: string;

  @ApiProperty({ type: String, format: "date-time" })
  createdAt!: Date;

  @ApiProperty({ type: String, format: "date-time" })
  updatedAt!: Date;
}
