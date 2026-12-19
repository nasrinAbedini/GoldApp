import { ApiProperty } from "@nestjs/swagger";
import { IsIn, IsNotEmpty, IsString, IsUUID, Matches } from "class-validator";

export class AdjustmentInput {
  @ApiProperty({ format: "uuid" })
  @IsUUID()
  userId!: string;

  @ApiProperty({ enum: ["IRR", "USDT"] })
  @IsIn(["IRR", "USDT"])
  currency!: "IRR" | "USDT";

  @ApiProperty({ type: String, example: "100000" })
  @IsString()
  @Matches(/^(?=.*[1-9])(0|[1-9]\d*)(\.\d{1,6})?$/)
  amount!: string;

  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @Matches(/\S/, { message: "reason must not be blank" })
  reason!: string;
}
