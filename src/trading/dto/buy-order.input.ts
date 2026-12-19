import { ApiProperty } from "@nestjs/swagger";
import { IsString, IsUUID, Matches, MaxLength } from "class-validator";

export class BuyOrderInput {
  @ApiProperty({ format: "uuid" })
  @IsUUID()
  userId!: string;

  @ApiProperty({
    type: String,
    description: "Positive decimal string specifying GOLD grams to buy",
    example: "0.01",
  })
  @IsString()
  @MaxLength(128)
  @Matches(/^(?=.*[1-9])(?:0|[1-9]\d*)(?:\.\d{1,18})?$/)
  goldAmount!: string;
}
