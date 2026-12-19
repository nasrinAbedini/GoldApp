import { Module } from "@nestjs/common";
import { LedgerModule } from "../ledger/ledger.module";
import { WalletModule } from "../wallet/wallet.module";
import { UsersController } from "./users.controller";
import { UserProvisioningService } from "./user-provisioning.service";

@Module({
  imports: [WalletModule, LedgerModule],
  controllers: [UsersController],
  providers: [UserProvisioningService],
  exports: [UserProvisioningService],
})
export class UsersModule {}
