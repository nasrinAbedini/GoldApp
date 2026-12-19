import { ClientSession } from "mongodb";
import { MongoDatabase } from "../src/database/database.module";
import { LedgerService, Entry } from "../src/ledger/ledger.service";

describe("legacy ledger input validation", () => {
  const service = new LedgerService({} as MongoDatabase);
  const session = {} as ClientSession;
  const entries: Entry[] = [
    {
      account: "ADJUSTMENT_CLEARING",
      amount: "1",
      currency: "IRR",
      side: "DEBIT",
    },
    {
      account: "USER_WALLET_AVAILABLE",
      userId: "11111111-1111-4111-8111-111111111111",
      amount: "1",
      currency: "IRR",
      side: "CREDIT",
    },
  ];

  it.each([
    ["referenceType", { referenceType: " " }],
    ["referenceId", { referenceId: "" }],
    ["description", { description: " \t" }],
  ])("rejects an empty ledger %s", async (_field, override) => {
    await expect(
      service.record(session, {
        entries,
        referenceType: "TEST",
        referenceId: "reference-1",
        description: "Valid description",
        ...override,
      }),
    ).rejects.toMatchObject({
      response: { code: "INVALID_LEDGER_REFERENCE" },
    });
  });

  it("rejects an over-scale legacy ledger amount explicitly", async () => {
    await expect(
      service.record(session, {
        entries: [
          { ...entries[0], amount: "1.0000001" },
          { ...entries[1], amount: "1.0000001" },
        ],
        referenceType: "TEST",
        referenceId: "reference-2",
        description: "Over-scale amount",
      }),
    ).rejects.toMatchObject({
      response: { code: "INVALID_LEDGER_AMOUNT" },
    });
  });
});
