import { ApiProperty } from "@nestjs/swagger";
import { WalletDiscrepancyOutput } from "./wallet-discrepancy.output";

export class ReconciliationPageOutput {
  @ApiProperty({ type: [WalletDiscrepancyOutput] })
  discrepancies!: WalletDiscrepancyOutput[];

  @ApiProperty({ nullable: true, type: String })
  nextCursor!: string | null;
}
