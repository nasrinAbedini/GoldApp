import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  Logger,
} from "@nestjs/common";
import { Response } from "express";

type RequestWithId = {
  requestId?: string;
  method?: string;
  route?: { path?: string };
};

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  catch(error: unknown, host: ArgumentsHost) {
    const http = host.switchToHttp();
    const response = http.getResponse<Response>();
    const request = http.getRequest<RequestWithId>();
    const status = error instanceof HttpException ? error.getStatus() : 500;
    const payload =
      error instanceof HttpException
        ? error.getResponse()
        : { code: "INTERNAL_ERROR", message: "Internal server error" };
    const errorCode = getErrorCode(payload);
    const diagnostic = {
      event: "http_request_failed",
      requestId: request.requestId ?? null,
      method: request.method ?? "unknown",
      route:
        typeof request.route?.path === "string"
          ? request.route.path
          : "unmatched",
      status,
      classification: status >= 500 ? "server_error" : "client_error",
      code: errorCode,
    };
    const serialized = JSON.stringify(diagnostic);
    if (status >= 500) this.logger.error(serialized);
    else this.logger.warn(serialized);
    response
      .status(status)
      .json(
        typeof payload === "string"
          ? { code: "ERROR", message: payload }
          : payload,
      );
  }
}

function getErrorCode(payload: string | object): string {
  if (typeof payload !== "object" || payload === null || !("code" in payload))
    return "HTTP_ERROR";
  const code = payload.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,80}$/.test(code)
    ? code
    : "HTTP_ERROR";
}
