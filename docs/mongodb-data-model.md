# MongoDB data model

## Phase 1 schema design

Mongoose schema definitions live in `src/database/schemas.ts`. MongoDB collection validators and explicitly-created indexes are applied by `MongoDatabase.ensureCollectionsAndIndexes()` in `src/database/database.module.ts`. `autoIndex` and `autoCreate` remain disabled, so startup configures the database directly instead of depending on Mongoose's production auto-index behavior.

| Collection         | Phase 1 fields and purpose                                                                                                                                                                                                               |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`            | `_id`, `name`, `createdAt`, `updatedAt`; minimal identity record only.                                                                                                                                                                   |
| `wallets`          | `_id`, `userId`, `asset` (`IRR`/`GOLD`), `availableBalance`, `reservedBalance`, timestamps; both balances are `Decimal128`, default to zero, and reject negative values. Unique `(userId, asset)` prevents duplicate wallets for a pair. |
| `ledger_entries`   | `_id`, `transactionId`, `userId`, `asset`, `account`, `entryType`, positive `Decimal128` `amount`, business reference, description, `createdAt`; transaction IDs group entries. It defines no ledger arithmetic.                         |
| `orders`           | `_id`, `userId`, `type`, `status`, `asset`, `amount`, `price`, `totalPrice`, `idempotencyKey`, optional provider request and failure details, timestamps. Monetary values use `Decimal128`.                                              |
| `idempotency_keys` | `_id`, `userId`, `key`, `requestHash`, `operationType`, optional `resourceId`, status, response, timestamps, `expiresAt`; unique `(userId, key)`.                                                                                        |

### Order statuses

- `PENDING`: accepted locally; provider processing has not begun.
- `RESERVED`: funds have been reserved for the order.
- `PROCESSING`: the provider request is in flight or has been accepted for processing.
- `SUCCEEDED`: the provider outcome is confirmed successful.
- `FAILED`: the provider outcome is confirmed failed.
- `UNKNOWN`: the provider outcome is not yet known.
- `RECONCILIATION_REQUIRED`: automated processing cannot safely determine or settle the final outcome; operational review is required.

These are schema-level meanings only; this phase adds no order state transitions or wallet operations.

### Index and uniqueness strategy

- Wallets: unique `(userId, asset)` prevents more than one wallet for a pair; existing API wallets retain their separate unique `(user_id, currency)` constraint. Creating both asset wallets for each user requires a user-provisioning workflow and is deliberately not implemented in this schema-only phase.
- Ledger entries: indexes on user/time, transaction ID, and business reference. A partial unique index on `(referenceType, referenceId, userId, asset, account, entryType)` prevents replaying the same business-event leg while allowing different entries for the same reference. This assumes one leg per user/asset/account/direction for a business reference; if future order flows need multiple same-direction legs in one account, they will need a stable leg identifier and the index should include it.
- Orders: `(userId, createdAt)`, `(status, createdAt)`, and partial unique `providerRequestId` when it is a string. Missing provider IDs do not collide.
- Idempotency: unique `(userId, key)` and a non-TTL `(status, expiresAt)` review index.

`expiresAt` is retention metadata, not permission to delete a record. There is intentionally no TTL index in this phase: MongoDB TTL deletion cannot check whether a related financial operation is still unresolved. Processing records use a null expiry; completed records can receive a retention date when business flows are implemented. Until a later cleanup process can prove an operation is terminal, records are retained.

Ledger fields are marked immutable in Mongoose, and the existing ledger service only inserts entries. This protects normal Mongoose update paths; direct raw-driver updates or privileged database access can bypass Mongoose immutability and are outside that guarantee.

### Financial precision

MongoDB stores amounts as BSON `Decimal128`; request-facing monetary values should remain decimal strings and be converted with `Decimal128.fromString()`. Convert stored values back with `Decimal128.toString()` when creating string API output. Do not pass financial values through JavaScript `Number` or JSON numeric values. Decimal128 extended JSON uses a `$numberDecimal` string representation and preserves decimal precision. Existing arithmetic helpers use fixed-scale `BigInt`; no arithmetic service is added in Phase 1.

## Compatibility with the existing application

This repository already has a running IRR/USDT financial implementation whose raw-driver code persists snake_case fields. Phase 1 adds the requested camelCase IRR/GOLD schema paths to the same `wallets`, `ledger_entries`, and `idempotency_keys` collections while retaining the existing fields and validators for the current API. The MongoDB validators accept either complete representation, and indexes are partial so documents from one representation do not collide with the other representation's uniqueness rules. The new `users` and `orders` collections are registered; the BUY/SELL order schema and its provider request ID/status fields are retained for the order phase.

This compatibility period means a collection can contain two document shapes. It is an interim choice to avoid breaking the existing application before a later, explicitly scoped model/API migration. Consumers must use the matching typed document shape; this phase does not translate between representations.

## Existing financial persistence

MongoDB remains the sole persistence system. Financial values are stored as BSON `Decimal128`, and the existing arithmetic helpers use six-place `BigInt` units. Multi-document financial operations use MongoDB sessions with snapshot reads and majority writes. The shared simulator service remains configured for the mock provider.

Order indexes retain unique provider request IDs when present. The existing reconciliation endpoint reads wallet and ledger data without correcting balances. It cannot infer an opening balance that has no corresponding ledger entry.

## Reconciliation behavior

The read-only reconciliation endpoint covers both persisted representations during the compatibility period: canonical `userId`/`asset` IRR/GOLD documents and legacy `user_id`/`currency` IRR/USDT documents. It compares available and reserved balances independently, includes wallet-only and ledger-only user/asset pairs, and combines records for the same user and asset. Clearing accounts are excluded from customer-balance totals.

Ledger totals are aggregated as Decimal128 in MongoDB. Reconciliation converts the resulting decimal strings to scaled `BigInt` coefficients for exact addition, comparison, and output; it does not use the six-place helper used by legacy wallet operations. The endpoint runs its reads in a snapshot transaction and never writes wallets, ledger entries, or corrections.

A positive canonical available balance without a corresponding `OPENING_BALANCE` credit to `USER_WALLET_AVAILABLE` is returned with `reason: "MISSING_OPENING_BALANCE"`, even if other ledger activity happens to make the arithmetic total match. A zero opening balance intentionally has no opening ledger entry and is not reported as missing. Legacy records do not have a canonical opening-balance convention, so they are reported using arithmetic discrepancies only. Reconciliation reports the missing evidence; it does not infer a starting amount or repair data.
