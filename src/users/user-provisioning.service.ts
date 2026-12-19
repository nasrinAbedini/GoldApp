import { Injectable } from "@nestjs/common";
import { ApiError } from "../common/errors";
import { validateNonNegativeDecimal } from "../config/initial-users";
import { MongoDatabase } from "../database/database.module";
import { UserDocument } from "../database/documents";
import { LedgerService } from "../ledger/ledger.service";
import { WalletService } from "../wallet/wallet.service";
import { ProvisionUserInput } from "./dto/input/provision-user.input";

const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type ProvisionBalances = { IRR: string; GOLD: string };

@Injectable()
export class UserProvisioningService {
  constructor(
    private readonly database: MongoDatabase,
    private readonly wallets: WalletService,
    private readonly ledger: LedgerService,
  ) {}

  async provision(
    input: ProvisionUserInput,
    balances: ProvisionBalances = { IRR: "0", GOLD: "0" },
  ) {
    const userId = input?.userId;
    const name = typeof input?.name === "string" ? input.name.trim() : "";
    if (typeof userId !== "string" || !uuidPattern.test(userId))
      throw new ApiError("INVALID_USER_ID", 400);
    if (name.length === 0 || name.length > 120)
      throw new ApiError("INVALID_USER_NAME", 400);
    const initialBalances = {
      IRR: validateNonNegativeDecimal(balances?.IRR, "IRR initial balance"),
      GOLD: validateNonNegativeDecimal(balances?.GOLD, "GOLD initial balance"),
    };

    let user: UserDocument | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        user = await this.database.transaction(async (session) => {
          const now = new Date();
          await this.database
            .collection<UserDocument>("users")
            .updateOne(
              { _id: userId },
              { $setOnInsert: { name, createdAt: now, updatedAt: now } },
              { upsert: true, session },
            );
          const existing = await this.database
            .collection<UserDocument>("users")
            .findOne({ _id: userId }, { session });
          if (!existing)
            throw new Error("User upsert completed without a user document");
          if (existing.name !== name)
            throw new ApiError("USER_ID_ALREADY_PROVISIONED", 409);

          for (const asset of ["IRR", "GOLD"] as const) {
            const created = await this.wallets.provisionCanonical(
              session,
              userId,
              asset,
              initialBalances[asset],
            );
            if (created) {
              await this.ledger.recordOpeningBalance(session, {
                userId,
                asset,
                amount: initialBalances[asset],
                referenceId: `${userId}:${asset}`,
                description: `Initial ${asset} wallet balance`,
              });
            }
          }
          return existing;
        });
        break;
      } catch (error) {
        if (!isDuplicateKeyError(error) || attempt === 2) throw error;
        if (
          error instanceof Error &&
          error.message.includes("ledger_business_event_leg_unique")
        )
          throw error;
      }
    }

    if (!user) throw new Error("User provisioning did not complete");
    return {
      userId: user._id,
      name: user.name,
      wallets: await this.wallets.getProvisionedWallets(userId),
    };
  }
}

function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === 11000
  );
}
