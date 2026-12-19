import { ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
} from "class-validator";

export class ReconciliationQueryInput {
  @ApiPropertyOptional({ minimum: 1, maximum: 200, default: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit = 100;

  @ApiPropertyOptional({
    description: "Opaque cursor returned by the previous page",
  })
  @IsOptional()
  @IsString()
  @Matches(/^[0-9a-f-]{36}\|(GOLD|IRR|USDT)$/i)
  cursor?: string;
}
