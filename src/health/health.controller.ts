import { Controller, Get, Logger, Res } from "@nestjs/common";
import { Response } from "express";
import { MongoDatabase } from "../database/database.module";

@Controller("health")
export class HealthController {
  private readonly logger = new Logger(HealthController.name);

  constructor(private readonly database: MongoDatabase) {}

  @Get("live")
  live() {
    return { status: "ok" };
  }

  @Get("ready")
  async ready(@Res() response: Response) {
    try {
      await this.database.ping();
      return response.status(200).json({
        status: "ok",
        checks: { mongodb: "ok" },
      });
    } catch (error) {
      this.logger.error(
        JSON.stringify({
          event: "readiness_check_failed",
          dependency: "mongodb",
          errorClass:
            error instanceof Error ? error.constructor.name : "UnknownError",
        }),
      );
      return response.status(503).json({
        status: "error",
        checks: { mongodb: "unavailable" },
      });
    }
  }
}
