import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import type { Request } from "express";
import { ApiHeader, ApiOperation, ApiTags } from "@nestjs/swagger";
import { BuyOrderInput } from "./dto/buy-order.input";
import { SellOrderInput } from "./dto/sell-order.input";
import { TradingService } from "./trading.service";

@ApiTags("orders")
@Controller("orders")
export class OrdersController {
  constructor(private readonly trading: TradingService) {}

  @Post("buy")
  @ApiOperation({ summary: "Buy GOLD using IRR at a fixed per-gram price" })
  @ApiHeader({
    name: "Idempotency-Key",
    required: true,
    example: "buy-001",
  })
  buy(
    @Body() input: BuyOrderInput,
    @Req() request: Request,
  ) {
    return this.trading.buy(
      input,
      getIdempotencyKey(request),
    );
  }

  @Post("sell")
  @ApiOperation({ summary: "Sell GOLD for IRR at a fixed per-gram price" })
  @ApiHeader({
    name: "Idempotency-Key",
    required: true,
    example: "sell-001",
  })
  sell(
    @Body() input: SellOrderInput,
    @Req() request: Request,
  ) {
    return this.trading.sell(
      input,
      getIdempotencyKey(request),
    );
  }

  @Get(":orderId")
  @ApiOperation({ summary: "Read a user's GOLD order status" })
  getOrder(
    @Param("orderId", new ParseUUIDPipe()) orderId: string,
    @Query("userId", new ParseUUIDPipe()) userId: string,
  ) {
    return this.trading.getOrder(userId, orderId);
  }
}

function getIdempotencyKey(request: Request): string | undefined {
  const value = request.headers["idempotency-key"];
  return typeof value === "string" ? value : undefined;
}
