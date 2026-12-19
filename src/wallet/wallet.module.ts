import { Module } from "@nestjs/common";
import { WalletService } from "./wallet.service";
import {
  WalletAdjustmentController,
  WalletController,
} from "./wallet.controller";
import { LedgerModule } from "../ledger/ledger.module";
import { IdempotencyModule } from "../idempotency/idempotency.module";
@Module({
  imports: [LedgerModule, IdempotencyModule],
  controllers: [WalletController, WalletAdjustmentController],
  providers: [WalletService],
  exports: [WalletService],
})
export class WalletModule {}
