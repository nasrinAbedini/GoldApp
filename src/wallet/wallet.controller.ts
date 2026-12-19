import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { Request } from "express";
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOkResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from "@nestjs/swagger";
import { ManagerAuthGuard } from "../common/manager-auth";
import { WalletService } from "./wallet.service";
import { AdjustmentInput } from "./dto/input/adjustment.input";
import { WalletLedgerQueryInput } from "./dto/input/wallet-ledger-query.input";
import { WalletBalancesOutput } from "./dto/output/wallet-balances.output";
import { WalletLedgerPageOutput } from "./dto/output/wallet-ledger.output";
@ApiTags("wallets")
@Controller("wallets")
export class WalletController {
  constructor(private readonly wallets: WalletService) {}
  @Get(":userId")
  @ApiOkResponse({ type: WalletBalancesOutput })
  get(@Param("userId", ParseUUIDPipe) userId: string) {
    return this.wallets.get(userId);
  }
  @Get(":userId/ledger")
  @ApiOkResponse({ type: WalletLedgerPageOutput })
  ledger(
    @Param("userId", ParseUUIDPipe) userId: string,
    @Query() query: WalletLedgerQueryInput,
  ) {
    return this.wallets.ledger(userId, query.cursor, query.limit);
  }
}

@ApiTags("wallets")
@Controller()
@UseGuards(ManagerAuthGuard)
@ApiBearerAuth()
@ApiHeader({
  name: "x-manager-id",
  required: true,
  description: "Manager UUID used for audit attribution.",
  schema: {
    type: "string",
    format: "uuid",
    example: "11111111-1111-4111-8111-111111111111",
  },
})
export class WalletAdjustmentController {
  constructor(private readonly wallets: WalletService) {}

  @Post("internal/adjustments")
  @ApiHeader({ name: "Idempotency-Key", required: true })
  @ApiUnauthorizedResponse({
    description: "Manager bearer token and x-manager-id are required",
  })
  adjustment(
    @Body() input: AdjustmentInput,
    @Req() request: Request & { requestId?: string },
  ) {
    const key = getSingleHeader(request, "idempotency-key");
    const managerId = getSingleHeader(request, "x-manager-id");
    return this.wallets.adjustment(input, key, managerId, request.requestId);
  }
}

function getSingleHeader(request: Request, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === "string" ? value : undefined;
}
