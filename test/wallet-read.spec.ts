import { Decimal128 } from "mongodb";
import { WalletService } from "../src/wallet/wallet.service";
import type { PhaseOneWalletDocument } from "../src/database/documents";

describe("WalletService.get", () => {
  const userId = "11111111-1111-4111-8111-111111111111";
  let wallets: PhaseOneWalletDocument[];
  let service: WalletService;
  let find: jest.Mock;
  let transaction: jest.Mock;

  beforeEach(() => {
    wallets = [];
    find = jest.fn(() => ({
      toArray: jest.fn().mockResolvedValue(wallets),
    }));
    transaction = jest.fn(() => {
      throw new Error("Wallet read must not start a transaction");
    });
    const database = {
      collection: jest.fn(() => ({ find })),
      transaction,
    };
    service = new WalletService(
      database as never,
      {} as never,
      {} as never,
    );
  });

  function wallet(
    asset: "IRR" | "GOLD",
    availableBalance: string,
    reservedBalance: string,
  ): PhaseOneWalletDocument {
    return {
      _id: `${userId}-${asset}`,
      userId,
      asset,
      availableBalance: Decimal128.fromString(availableBalance),
      reservedBalance: Decimal128.fromString(reservedBalance),
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
  }

  it("returns both existing canonical wallets", async () => {
    wallets = [
      wallet("IRR", "1250", "50"),
      wallet("GOLD", "0.25", "0.05"),
    ];

    await expect(service.get(userId)).resolves.toEqual({
      userId,
      wallets: [
        {
          asset: "IRR",
          availableBalance: "1250",
          reservedBalance: "50",
        },
        {
          asset: "GOLD",
          availableBalance: "0.25",
          reservedBalance: "0.05",
        },
      ],
    });
  });

  it("returns zero balances for a missing asset without creating it", async () => {
    wallets = [wallet("IRR", "1250", "50")];

    await expect(service.get(userId)).resolves.toEqual({
      userId,
      wallets: [
        {
          asset: "IRR",
          availableBalance: "1250",
          reservedBalance: "50",
        },
        {
          asset: "GOLD",
          availableBalance: "0",
          reservedBalance: "0",
        },
      ],
    });
    expect(find).toHaveBeenCalledWith({
      userId,
      asset: { $in: ["IRR", "GOLD"] },
    });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("returns zero balances for both missing assets without creating wallets", async () => {
    await expect(service.get(userId)).resolves.toEqual({
      userId,
      wallets: [
        {
          asset: "IRR",
          availableBalance: "0",
          reservedBalance: "0",
        },
        {
          asset: "GOLD",
          availableBalance: "0",
          reservedBalance: "0",
        },
      ],
    });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("preserves Decimal128 precision as strings", async () => {
    const available = "0.1234567890123456789012345678901234";
    const reserved = "0.0000000000000000000000000000000001";
    wallets = [wallet("IRR", available, reserved)];

    const result = await service.get(userId);

    expect(result.wallets[0]).toEqual({
      asset: "IRR",
      availableBalance: available,
      reservedBalance: reserved,
    });
  });
});
