import { Injectable, Logger, NestMiddleware } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { NextFunction, Request, Response } from "express";

type RequestWithId = Request & { requestId?: string };

@Injectable()
export class RequestObservabilityMiddleware implements NestMiddleware {
  private readonly logger = new Logger(RequestObservabilityMiddleware.name);

  use(request: RequestWithId, response: Response, next: NextFunction) {
    const suppliedId = request.header("x-request-id");
    const requestId =
      suppliedId &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        suppliedId,
      )
        ? suppliedId
        : randomUUID();
    const startedAt = performance.now();
    request.requestId = requestId;
    response.setHeader("x-request-id", requestId);
    response.once("finish", () => {
      const route = request.route?.path;
      this.logger.log(
        JSON.stringify({
          event: "http_request_completed",
          requestId,
          method: request.method,
          route: typeof route === "string" ? route : "unmatched",
          status: response.statusCode,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        }),
      );
    });
    next();
  }
}
