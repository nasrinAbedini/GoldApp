import {
  ArgumentsHost,
  BadRequestException,
  INestApplication,
  Logger,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { Response } from "express";
import { HealthController } from "../src/health/health.controller";
import { MongoDatabase } from "../src/database/database.module";
import { RequestObservabilityMiddleware } from "../src/common/request-observability.middleware";
import { ApiExceptionFilter } from "../src/common/exception.filter";
import { WalletService } from "../src/wallet/wallet.service";
import { LedgerService } from "../src/ledger/ledger.service";
import { IdempotencyService } from "../src/idempotency/idempotency.service";

describe("financial operation diagnostics", () => {
  afterEach(() => jest.restoreAllMocks());

  it("logs successful financial operation references without financial payloads", async () => {
    const log = jest.spyOn(Logger.prototype, "log").mockImplementation();
    const idempotency = {
      run: jest.fn().mockResolvedValue({
        adjustmentId: "adjustment-reference",
        status: "SUCCEEDED",
      }),
    };
    const service = new WalletService(
      {} as MongoDatabase,
      {} as LedgerService,
      idempotency as unknown as IdempotencyService,
    );

    await service.adjustment(
      {
        userId: "11111111-1111-4111-8111-111111111111",
        currency: "IRR",
        amount: "12345",
        reason: "private reason",
      },
      "private-idempotency-key",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    );

    const event = JSON.parse(log.mock.calls[0][0] as string);
    expect(event).toMatchObject({
      event: "financial_operation_completed",
      operation: "wallet_adjustment",
      outcome: "succeeded",
      requestId: "33333333-3333-4333-8333-333333333333",
      transactionReference: "adjustment-reference",
    });
    expect(log.mock.calls[0][0]).not.toContain("12345");
    expect(log.mock.calls[0][0]).not.toContain("private reason");
    expect(log.mock.calls[0][0]).not.toContain("private-idempotency-key");
  });

  it("logs a safe failure code and rethrows the original financial error", async () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    const failure = new BadRequestException({
      code: "INVALID_AMOUNT",
      message: "Sensitive amount detail",
    });
    const idempotency = {
      run: jest.fn().mockRejectedValue(failure),
    };
    const service = new WalletService(
      {} as MongoDatabase,
      {} as LedgerService,
      idempotency as unknown as IdempotencyService,
    );

    await expect(
      service.adjustment(
        {
          userId: "11111111-1111-4111-8111-111111111111",
          currency: "IRR",
          amount: "1",
          reason: "request",
        },
        "key",
        "22222222-2222-4222-8222-222222222222",
      ),
    ).rejects.toBe(failure);

    expect(JSON.parse(warn.mock.calls[0][0] as string)).toMatchObject({
      event: "financial_operation_completed",
      operation: "wallet_adjustment",
      outcome: "failed",
      code: "INVALID_AMOUNT",
      status: 400,
    });
    expect(warn.mock.calls[0][0]).not.toContain("Sensitive amount detail");
  });
});

describe("API exception diagnostics", () => {
  afterEach(() => jest.restoreAllMocks());

  it("classifies client errors and correlates them without logging payloads", () => {
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
    const json = jest.fn();
    const status = jest.fn().mockReturnValue({ json });
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({ status }),
        getRequest: () => ({
          requestId: "11111111-1111-4111-8111-111111111111",
          method: "POST",
          route: { path: "/internal/adjustments" },
        }),
      }),
    } as unknown as ArgumentsHost;

    new ApiExceptionFilter().catch(
      new BadRequestException({
        code: "INVALID_AMOUNT",
        message: "Financial amount payload",
      }),
      host,
    );

    const event = JSON.parse(warn.mock.calls[0][0] as string);
    expect(event).toMatchObject({
      event: "http_request_failed",
      requestId: "11111111-1111-4111-8111-111111111111",
      method: "POST",
      route: "/internal/adjustments",
      status: 400,
      classification: "client_error",
      code: "INVALID_AMOUNT",
    });
    expect(warn.mock.calls[0][0]).not.toContain("Financial amount payload");
    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({
      code: "INVALID_AMOUNT",
      message: "Financial amount payload",
    });
  });

  it("does not log unexpected server error messages", () => {
    const error = jest.spyOn(Logger.prototype, "error").mockImplementation();
    const host = {
      switchToHttp: () => ({
        getResponse: () => ({ status: () => ({ json: jest.fn() }) }),
        getRequest: () => ({ requestId: "request-id", method: "GET" }),
      }),
    } as unknown as ArgumentsHost;

    new ApiExceptionFilter().catch(
      new Error("mongodb://user:password@host/secret"),
      host,
    );

    expect(error.mock.calls[0][0]).toContain('"classification":"server_error"');
    expect(error.mock.calls[0][0]).not.toContain("password");
    expect(error.mock.calls[0][0]).not.toContain("secret");
  });
});

describe("request observability middleware", () => {
  afterEach(() => jest.restoreAllMocks());

  it("propagates a safe request ID and logs only route metadata", () => {
    const log = jest.spyOn(Logger.prototype, "log").mockImplementation();
    const finishHandlers: Array<() => void> = [];
    const setHeader = jest.fn();
    const next = jest.fn();
    const request = {
      header: jest.fn().mockReturnValue("11111111-1111-4111-8111-111111111111"),
      method: "GET",
      originalUrl: "/wallets/private-user?token=secret",
      route: { path: "/wallets/:userId" },
    };
    const response = {
      statusCode: 200,
      setHeader,
      once: (_event: string, handler: () => void) =>
        finishHandlers.push(handler),
    };

    new RequestObservabilityMiddleware().use(
      request as never,
      response as unknown as Response,
      next,
    );
    finishHandlers[0]();

    expect(setHeader).toHaveBeenCalledWith(
      "x-request-id",
      "11111111-1111-4111-8111-111111111111",
    );
    expect(next).toHaveBeenCalledTimes(1);
    const event = JSON.parse(log.mock.calls[0][0] as string);
    expect(event).toMatchObject({
      event: "http_request_completed",
      requestId: "11111111-1111-4111-8111-111111111111",
      method: "GET",
      route: "/wallets/:userId",
      status: 200,
    });
    expect(JSON.stringify(event)).not.toContain("private-user");
    expect(JSON.stringify(event)).not.toContain("secret");
  });

  it("replaces unsafe supplied request IDs", () => {
    const log = jest.spyOn(Logger.prototype, "log").mockImplementation();
    const finishHandlers: Array<() => void> = [];
    const setHeader = jest.fn();
    const request = {
      header: jest.fn().mockReturnValue("bad id\r\nx-token:secret"),
      method: "POST",
      route: undefined,
    };
    const response = {
      statusCode: 401,
      setHeader,
      once: (_event: string, handler: () => void) =>
        finishHandlers.push(handler),
    };

    new RequestObservabilityMiddleware().use(
      request as never,
      response as unknown as Response,
      jest.fn(),
    );
    finishHandlers[0]();

    const requestId = setHeader.mock.calls[0][1] as string;
    expect(requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(
      JSON.stringify(JSON.parse(log.mock.calls[0][0] as string)),
    ).not.toContain("secret");
  });
});

describe("health endpoints", () => {
  let app: INestApplication;
  const ping = jest.fn<Promise<void>, []>();

  beforeEach(async () => {
    ping.mockReset().mockResolvedValue(undefined);
    const moduleRef = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [{ provide: MongoDatabase, useValue: { ping } }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0);
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  it("reports liveness without querying MongoDB", async () => {
    const response = await fetch(`${await app.getUrl()}/health/live`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: "ok" });
    expect(ping).not.toHaveBeenCalled();
  });

  it("reports readiness only after MongoDB responds to ping", async () => {
    const response = await fetch(`${await app.getUrl()}/health/ready`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "ok",
      checks: { mongodb: "ok" },
    });
    expect(ping).toHaveBeenCalledTimes(1);
  });

  it("returns a generic unavailable status when MongoDB ping fails", async () => {
    const errorLog = jest.spyOn(Logger.prototype, "error").mockImplementation();
    ping.mockRejectedValue(new Error("mongodb://user:password@host/secret"));

    const response = await fetch(`${await app.getUrl()}/health/ready`);

    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toEqual({
      status: "error",
      checks: { mongodb: "unavailable" },
    });
    expect(JSON.stringify(body)).not.toContain("password");
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('"event":"readiness_check_failed"'),
    );
    expect(errorLog.mock.calls[0][0]).not.toContain("password");
  });
});
