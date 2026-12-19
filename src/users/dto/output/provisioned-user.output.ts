import { ApiProperty } from "@nestjs/swagger";
import { WalletOutput } from "../../../wallet/dto/output/wallet.output";

export class ProvisionedUserOutput {
  @ApiProperty({ format: "uuid" })
  userId!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({ type: [WalletOutput] })
  wallets!: WalletOutput[];
}
