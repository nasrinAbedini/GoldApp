import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";
import { ProvisionUserInput } from "../src/users/dto/input/provision-user.input";
import { parseInitialUsers } from "../src/config/initial-users";

const validId = "11111111-1111-4111-8111-111111111115";

describe("initial user seed configuration", () => {
  it("parses balances as exact decimal strings", () => {
    expect(
      parseInitialUsers(
        JSON.stringify([
          {
            userId: validId,
            name: " Seed User ",
            irrBalance: "90071992547409931234567890",
            goldBalance: "0.1234567890123456789012345678901234",
          },
        ]),
      ),
    ).toEqual([
      {
        userId: validId,
        name: "Seed User",
        irrBalance: "90071992547409931234567890",
        goldBalance: "0.1234567890123456789012345678901234",
      },
    ]);
  });

  it.each([
    [undefined, "INITIAL_USERS must be configured"],
    ["not-json", "INITIAL_USERS must be valid JSON"],
    ["[]", "INITIAL_USERS must be a non-empty JSON array"],
    [
      JSON.stringify([
        { userId: "bad-id", name: "User", irrBalance: "0", goldBalance: "0" },
      ]),
      "INITIAL_USERS[0].userId must be a UUID",
    ],
    [
      JSON.stringify([
        {
          userId: validId,
          name: "User",
          irrBalance: 10,
          goldBalance: "0",
        },
      ]),
      "INITIAL_USERS[0].irrBalance must be a non-negative decimal string",
    ],
    [
      JSON.stringify([
        {
          userId: validId,
          name: "User",
          irrBalance: "-1",
          goldBalance: "0",
        },
      ]),
      "INITIAL_USERS[0].irrBalance must be a non-negative decimal string",
    ],
  ])("rejects invalid seed configuration", (raw, message) => {
    expect(() => parseInitialUsers(raw)).toThrow(message);
  });
});

describe("user provisioning request validation", () => {
  it("accepts a user ID and trims the name", async () => {
    const input = plainToInstance(ProvisionUserInput, {
      userId: validId,
      name: "  Seed User  ",
    });
    expect(await validate(input)).toHaveLength(0);
  });

  it("rejects invalid IDs, blank names, and undeclared balance fields", async () => {
    const input = plainToInstance(ProvisionUserInput, {
      userId: "invalid",
      name: "   ",
      irrBalance: "1000",
    });
    expect(
      (
        await validate(input, {
          whitelist: true,
          forbidNonWhitelisted: true,
        })
      ).length,
    ).toBeGreaterThan(0);
  });
});
