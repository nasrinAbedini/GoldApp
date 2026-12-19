import { Module } from "@nestjs/common";
import { IdempotencyModule } from "../idempotency/idempotency.module";
import { LedgerModule } from "../ledger/ledger.module";
import { MockGoldProvider } from "./mock-gold-provider.service";
import { OrdersController } from "./orders.controller";
import { TradingService } from "./trading.service";

@Module({
  imports: [LedgerModule, IdempotencyModule],
  controllers: [OrdersController],
  providers: [MockGoldProvider, TradingService],
  exports: [TradingService, MockGoldProvider],
})
export class TradingModule {}
