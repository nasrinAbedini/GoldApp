import { ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  Min,
  Matches,
} from "class-validator";

export class WalletLedgerQueryInput {
  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 50 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 50;

  @ApiPropertyOptional({
    description:
      "Opaque cursor returned by the previous page. Legacy UUID cursors remain supported.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^(?:[0-9a-f-]{36}|v1\.[A-Za-z0-9_-]+)$/i)
  cursor?: string;
}
