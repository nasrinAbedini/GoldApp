import { ApiProperty } from "@nestjs/swagger";
import { Asset } from "../../../database/documents";

export class WalletAssetBalanceOutput {
  @ApiProperty({ enum: ["IRR", "GOLD"] })
  asset!: Asset;

  @ApiProperty({ type: String, example: "1000.25" })
  availableBalance!: string;

  @ApiProperty({ type: String, example: "0" })
  reservedBalance!: string;
}

export class WalletBalancesOutput {
  @ApiProperty({ format: "uuid" })
  userId!: string;

  @ApiProperty({ type: [WalletAssetBalanceOutput] })
  wallets!: WalletAssetBalanceOutput[];
}
