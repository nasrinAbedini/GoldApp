import {
  MiddlewareConsumer,
  Module,
  NestModule,
  RequestMethod,
} from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { validateEnvironment } from "./config/environment";
import { DatabaseModule } from "./database/database.module";
import { WalletModule } from "./wallet/wallet.module";
import { LedgerModule } from "./ledger/ledger.module";
import { IdempotencyModule } from "./idempotency/idempotency.module";
import { APP_FILTER } from "@nestjs/core";
import { ApiExceptionFilter } from "./common/exception.filter";
import { ReconciliationModule } from "./reconciliation/reconciliation.module";
import { UsersModule } from "./users/users.module";
import { RequestObservabilityMiddleware } from "./common/request-observability.middleware";
import { HealthModule } from "./health/health.module";
import { TradingModule } from "./trading/trading.module";

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validateEnvironment }),
    DatabaseModule,
    WalletModule,
    LedgerModule,
    IdempotencyModule,
    ReconciliationModule,
    UsersModule,
    HealthModule,
    TradingModule,
  ],
  providers: [{ provide: APP_FILTER, useClass: ApiExceptionFilter }],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply(RequestObservabilityMiddleware)
      .forRoutes({ path: "*", method: RequestMethod.ALL });
  }
}
