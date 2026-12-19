import {
  BadRequestException,
  INestApplication,
  ValidationPipe,
} from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { WalletService } from "../src/wallet/wallet.service";
import {
  WalletAdjustmentController,
  WalletController,
} from "../src/wallet/wallet.controller";
import { OrdersController } from "../src/trading/orders.controller";
import { TradingService } from "../src/trading/trading.service";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";

describe("financial API security and validation", () => {
  const managerId = "11111111-1111-4111-8111-111111111111";
  const token = "phase-8-test-manager-token";
  const previousManagerToken = process.env.MANAGER_TOKEN;
  let app: INestApplication;
  let adjustment: jest.Mock;
  let ledger: jest.Mock;
  let buy: jest.Mock;
  let sell: jest.Mock;

  beforeEach(async () => {
    process.env.MANAGER_TOKEN = token;
    adjustment = jest.fn().mockResolvedValue({
      adjustmentId: "adjustment-1",
      status: "SUCCEEDED",
    });
    ledger = jest.fn().mockResolvedValue({ items: [], nextCursor: null });
    const requireKey = (key?: string) =>
      key
        ? Promise.resolve({ orderId: "order" })
        : Promise.reject(
            new BadRequestException({ code: "IDEMPOTENCY_KEY_REQUIRED" }),
          );
    buy = jest.fn((_input: unknown, key: string | undefined) =>
      requireKey(key),
    );
    sell = jest.fn((_input: unknown, key: string | undefined) =>
      requireKey(key),
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [
        WalletController,
        WalletAdjustmentController,
        OrdersController,
      ],
      providers: [
        {
          provide: WalletService,
          useValue: { adjustment, ledger },
        },
        { provide: TradingService, useValue: { buy, sell } },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.listen(0);
  });

  afterEach(async () => {
    await app.close();
    if (previousManagerToken === undefined) delete process.env.MANAGER_TOKEN;
    else process.env.MANAGER_TOKEN = previousManagerToken;
  });

  function managerHeaders(extra: Record<string, string> = {}) {
    return {
      authorization: `Bearer ${token}`,
      "x-manager-id": managerId,
      "idempotency-key": "phase-8-adjustment-1",
      "content-type": "application/json",
      ...extra,
    };
  }

  const validAdjustment = {
    userId: managerId,
    currency: "IRR",
    amount: "100",
    reason: "Authorized test adjustment",
  };

  it("rejects unauthenticated internal adjustments", async () => {
    const response = await fetch(`${await app.getUrl()}/internal/adjustments`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validAdjustment),
    });

    expect(response.status).toBe(401);
    expect(adjustment).not.toHaveBeenCalled();
  });

  it("rejects a malformed manager UUID", async () => {
    const response = await fetch(`${await app.getUrl()}/internal/adjustments`, {
      method: "POST",
      headers: managerHeaders({ "x-manager-id": "not-a-uuid" }),
      body: JSON.stringify(validAdjustment),
    });

    expect(response.status).toBe(401);
    expect(adjustment).not.toHaveBeenCalled();
  });

  it("fails closed when the manager token is not configured", async () => {
    delete process.env.MANAGER_TOKEN;
    const response = await fetch(`${await app.getUrl()}/internal/adjustments`, {
      method: "POST",
      headers: managerHeaders(),
      body: JSON.stringify(validAdjustment),
    });

    expect(response.status).toBe(401);
    expect(adjustment).not.toHaveBeenCalled();
  });

  it("passes the authenticated manager identity for audit recording", async () => {
    const response = await fetch(`${await app.getUrl()}/internal/adjustments`, {
      method: "POST",
      headers: managerHeaders(),
      body: JSON.stringify(validAdjustment),
    });

    expect(response.status).toBe(201);
    expect(adjustment).toHaveBeenCalledWith(
      validAdjustment,
      "phase-8-adjustment-1",
      managerId,
      undefined,
    );
  });

  it.each(["0", "0.000000", "-1", "1.0000001", "1e3", "01"])(
    "rejects invalid adjustment amount %s before service execution",
    async (amount) => {
      const response = await fetch(
        `${await app.getUrl()}/internal/adjustments`,
        {
          method: "POST",
          headers: managerHeaders(),
          body: JSON.stringify({ ...validAdjustment, amount }),
        },
      );

      expect(response.status).toBe(400);
      expect(adjustment).not.toHaveBeenCalled();
    },
  );

  it("rejects invalid users, assets, and mass-assigned wallet fields", async () => {
    for (const body of [
      { ...validAdjustment, userId: "not-a-uuid" },
      { ...validAdjustment, currency: "GOLD" },
      { ...validAdjustment, available_balance: "999999" },
    ]) {
      const response = await fetch(
        `${await app.getUrl()}/internal/adjustments`,
        {
          method: "POST",
          headers: managerHeaders(),
          body: JSON.stringify(body),
        },
      );
      expect(response.status).toBe(400);
    }

    expect(adjustment).not.toHaveBeenCalled();
  });

  it("rejects ledger pagination values outside the safe bounded range", async () => {
    const response = await fetch(
      `${await app.getUrl()}/wallets/${managerId}/ledger?limit=9007199254740993`,
    );

    expect(response.status).toBe(400);
    expect(ledger).not.toHaveBeenCalled();
  });

  it("accepts BUY and SELL goldAmount requests with one documented idempotency header", async () => {
    const userId = "3fa85f64-5717-4562-b3fc-2c963f66afa6";
    const buyBody = { userId, goldAmount: "0.01" };
    const sellBody = { userId, goldAmount: "0.01" };

    const buyResponse = await fetch(`${await app.getUrl()}/orders/buy`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "buy-contract-1",
      },
      body: JSON.stringify(buyBody),
    });
    const sellResponse = await fetch(`${await app.getUrl()}/orders/sell`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "sell-contract-1",
      },
      body: JSON.stringify(sellBody),
    });

    expect(buyResponse.status).toBe(201);
    expect(sellResponse.status).toBe(201);
    expect(buy).toHaveBeenCalledWith(buyBody, "buy-contract-1");
    expect(sell).toHaveBeenCalledWith(sellBody, "sell-contract-1");

    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder()
        .setTitle("test")
        .setVersion("1")
        .addBearerAuth(
          {
            type: "http",
            scheme: "bearer",
            description: "Enter the MANAGER_TOKEN value.",
          },
          "bearer",
        )
        .build(),
    );
    expect(document.components?.securitySchemes?.bearer).toMatchObject({
      type: "http",
      scheme: "bearer",
    });
    expect(document.paths["/internal/adjustments"]?.post?.security).toContainEqual(
      { bearer: [] },
    );
    const adjustmentParameters =
      document.paths["/internal/adjustments"]?.post?.parameters ?? [];
    expect(
      adjustmentParameters.filter(
        (parameter) =>
          "in" in parameter &&
          parameter.in === "header" &&
          "name" in parameter &&
          typeof parameter.name === "string" &&
          parameter.name.toLowerCase() === "authorization",
      ),
    ).toHaveLength(0);
    for (const headerName of ["x-manager-id", "Idempotency-Key"]) {
      expect(
        adjustmentParameters.filter(
          (parameter) =>
            "in" in parameter &&
            parameter.in === "header" &&
            "name" in parameter &&
            typeof parameter.name === "string" &&
            parameter.name.toLowerCase() === headerName.toLowerCase() &&
            "required" in parameter &&
            parameter.required === true,
        ),
      ).toHaveLength(1);
    }
    const managerIdHeader = adjustmentParameters.find(
      (parameter) =>
        "in" in parameter &&
        parameter.in === "header" &&
        "name" in parameter &&
        parameter.name === "x-manager-id",
    );
    expect(managerIdHeader).toMatchObject({
      required: true,
      schema: { type: "string", format: "uuid" },
    });

    for (const path of ["/orders/buy", "/orders/sell"]) {
      const parameters = document.paths[path]?.post?.parameters ?? [];
      expect(
        parameters.filter(
          (parameter) =>
            "in" in parameter &&
            parameter.in === "header" &&
            "name" in parameter &&
            parameter.name === "Idempotency-Key" &&
            "required" in parameter &&
            parameter.required === true,
        ),
      ).toHaveLength(1);
    }
  });

  it.each([
    ["/orders/buy", { amountIrr: "950000", pricePerGram: "1" }],
    ["/orders/sell", { amountIrr: "950000", pricePerGram: "1" }],
  ])("rejects removed financial request fields at %s", async (path, extra) => {
    const response = await fetch(`${await app.getUrl()}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": "invalid-contract-1",
      },
      body: JSON.stringify({
        userId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
        goldAmount: "0.01",
        ...extra,
      }),
    });

    expect(response.status).toBe(400);
    expect(buy).not.toHaveBeenCalled();
    expect(sell).not.toHaveBeenCalled();
  });

  it.each(["/orders/buy", "/orders/sell"])(
    "rejects a missing Idempotency-Key header at %s",
    async (path) => {
      const response = await fetch(`${await app.getUrl()}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          userId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
          goldAmount: "0.01",
        }),
      });

      expect(response.status).toBe(400);
      if (path.endsWith("buy"))
        expect(buy).toHaveBeenCalledWith(
          {
            userId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
            goldAmount: "0.01",
          },
          undefined,
        );
      else
        expect(sell).toHaveBeenCalledWith(
          {
            userId: "3fa85f64-5717-4562-b3fc-2c963f66afa6",
            goldAmount: "0.01",
          },
          undefined,
        );
    },
  );
});
