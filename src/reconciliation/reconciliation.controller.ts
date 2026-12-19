import { Controller, Get, Query, UseGuards } from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
  ApiBadRequestResponse,
} from "@nestjs/swagger";
import { ManagerAuthGuard } from "../common/manager-auth";
import { ReconciliationQueryInput } from "./dto/input/reconciliation-query.input";
import { ReconciliationPageOutput } from "./dto/output/reconciliation-page.output";
import { ReconciliationService } from "./reconciliation.service";

@ApiTags("internal reconciliation")
@Controller("internal/reconciliation")
@UseGuards(ManagerAuthGuard)
@ApiBearerAuth()
@ApiHeader({ name: "x-manager-id", required: true })
export class ReconciliationController {
  constructor(private readonly reconciliation: ReconciliationService) {}

  @Get("wallets")
  @ApiOperation({
    summary: "Compare recorded wallet balances with immutable ledger totals",
    description:
      "Read-only, snapshot-consistent report. Monetary fields are decimal strings; difference is recordedBalance minus calculatedBalance.",
  })
  @ApiOkResponse({ type: ReconciliationPageOutput })
  @ApiUnauthorizedResponse({
    description: "Manager bearer token and x-manager-id are required",
  })
  @ApiBadRequestResponse({ description: "Invalid limit or cursor" })
  wallets(@Query() query: ReconciliationQueryInput) {
    return this.reconciliation.scan(query);
  }
}
