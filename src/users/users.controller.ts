import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
} from "@nestjs/common";
import { ApiCreatedResponse, ApiOkResponse, ApiTags } from "@nestjs/swagger";
import { Asset } from "../database/documents";
import { WalletOutput } from "../wallet/dto/output/wallet.output";
import { WalletService } from "../wallet/wallet.service";
import { ProvisionUserInput } from "./dto/input/provision-user.input";
import { ProvisionedUserOutput } from "./dto/output/provisioned-user.output";
import { UserProvisioningService } from "./user-provisioning.service";

@ApiTags("users")
@Controller("users")
export class UsersController {
  constructor(
    private readonly provisioning: UserProvisioningService,
    private readonly wallets: WalletService,
  ) {}

  @Post()
  @ApiCreatedResponse({ type: ProvisionedUserOutput })
  provision(@Body() input: ProvisionUserInput) {
    return this.provisioning.provision(input);
  }

  @Get(":userId/wallets")
  @ApiOkResponse({ type: [WalletOutput] })
  getWallets(@Param("userId", ParseUUIDPipe) userId: string) {
    return this.wallets.getProvisionedWallets(userId);
  }

  @Get(":userId/wallets/:asset")
  @ApiOkResponse({ type: WalletOutput })
  getWallet(
    @Param("userId", ParseUUIDPipe) userId: string,
    @Param("asset") asset: Asset,
  ) {
    if (asset !== "IRR" && asset !== "GOLD")
      throw new BadRequestException({
        code: "INVALID_ASSET",
        message: "Asset must be IRR or GOLD",
      });
    return this.wallets.getProvisionedWallet(userId, asset);
  }
}
