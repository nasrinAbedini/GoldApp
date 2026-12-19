# Wallet Reconciliation: Pre-MongoDB Codebase Analysis

> This is the requested baseline audit of the code before the MongoDB implementation. Its PostgreSQL findings describe the repository at that time. The current MongoDB runtime and reconciliation API are documented in [mongodb-data-model.md](mongodb-data-model.md).

## Scope

At the time of this baseline audit, the repository was a NestJS/PostgreSQL wallet backend and did not contain a MongoDB, gold, or buy/sell order subsystem. The analysis distinguishes actual behavior from the gold/order behavior asked about in the original request. The submitted prompt ended during the Phase 5 question about decimal libraries; this report answers the visible questions.

## Phase 1: Project Structure and Architecture

### Architecture and persistence

The application is a NestJS modular monolith. `src/app.module.ts` (`AppModule`) composes the Wallet, Ledger, Payment, Withdrawal, integration, idempotency, and webhook modules. The database module creates a TypeORM `DataSource`, but uses explicit SQL and has `entities: []` and `synchronize: false` (`src/database/database.module.ts`, `DatabaseModule`). Schema is defined in TypeORM migrations rather than entity classes.

| Concern                           | Location and implementation                                                                                                                                                                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Wallet module and service         | `src/wallet/wallet.module.ts`, `WalletModule`; `src/wallet/wallet.service.ts`, `WalletService.ensure`, `get`, and `ledger`; `src/wallet/wallet.controller.ts`, `WalletController`                                                                |
| Ledger module and service         | `src/ledger/ledger.module.ts`, `LedgerModule`; `src/ledger/ledger.service.ts`, `LedgerService.record`                                                                                                                                            |
| SQL schema                        | `src/database/migrations/1763000000000-InitialSchema.ts`, `InitialSchema1763000000000.up`; returned-withdrawal status extension in `src/database/migrations/1763100000000-AllowReturnedWithdrawal.ts`, `AllowReturnedWithdrawal1763100000000.up` |
| Query helper                      | `src/database/query-rows.ts`, `queryRows`                                                                                                                                                                                                        |
| Payment service                   | `src/payment/payment.service.ts`, `PaymentService`                                                                                                                                                                                               |
| Withdrawal and adjustment service | `src/withdrawal/withdrawal.service.ts`, `WithdrawalService`                                                                                                                                                                                      |

There is no `User` table/model, `Order` table/model, or standalone `Transaction` table/model in the migrations or source tree. `user_id` is stored as a UUID without a declared foreign key to a User table. `payments.order_id` is a unique PSP order identifier, not an Order aggregate. `ledger_entries.transaction_id` groups ledger rows; it does not point to a transaction table. Payments and withdrawals are separate workflow records with statuses.

No repository classes or ORM entity repositories are defined. Services issue parameterized SQL through `DataSource` or `EntityManager`; `queryRows` is the shared result helper.

MongoDB transactions are not used. The database driver is PostgreSQL through TypeORM (`src/database/database.module.ts`, `DatabaseModule`), and financial units of work use `DataSource.transaction`.

### Error handling and logging

`src/common/errors.ts`, `ApiError`, wraps a code/message/details payload in a Nest `HttpException`. `src/common/exception.filter.ts`, `ApiExceptionFilter.catch`, returns HTTP exception payloads and maps uncaught errors to a generic `INTERNAL_ERROR` response. `src/main.ts`, `bootstrap`, installs a global `ValidationPipe` with whitelist and non-whitelisted-field rejection. Controllers also use DTO validators.

There is no application-level structured logger or explicit logging in the financial services or exception filter. `src/database/database.module.ts`, `DatabaseModule` enables TypeORM SQL logging only when `NODE_ENV === 'development'`. Nest's framework logger is used implicitly at bootstrap; no project-specific error/audit log strategy is visible.

## Phase 2: Wallet Implementation

### Storage and assets

`wallets` is defined in `src/database/migrations/1763000000000-InitialSchema.ts`, `InitialSchema1763000000000.up`. A row is keyed by a UUID `id` and has `user_id`, `currency`, `available_balance`, and `reserved_balance`, plus timestamps. `(user_id, currency)` is unique. Supported currencies are `IRR` and `USDT`; there is no gold asset or gold weight column. The README and withdrawal DTO describe IRR monetary amounts as Toman-denominated, despite the currency code.

Available and reserved amounts are separate `NUMERIC(20,6)` columns. Both must be nonnegative. For IRR, the schema also requires both columns to be integral (`trunc(balance) = balance`). USDT can use up to the schema's six fractional digits.

### Balance reads and writes

`WalletService.ensure(manager, userId, currency)` inserts a zero wallet if needed, then selects its row `FOR UPDATE`. `WalletService.get(userId)` runs a transaction and performs an `INSERT ... ON CONFLICT ... DO UPDATE ... RETURNING *`; consequently the wallet GET path can create a zero-balance row. `WalletService.ledger` reads paginated ledger entries; it does not change balances.

Balance writes are not centralized in a single balance-mutation method. Financial service methods use `WalletService.ensure` for the wallet lock, then update the wallet themselves:

- Deposits: `PaymentService.confirm` credits available balance.
- Withdrawals: `WithdrawalService.create` moves available to reserved; `finish` settles or releases; `returned` releases or compensates a settled payout.
- Manual adjustments: `WithdrawalService.adjustment` credits available balance.

There are no gold buy/sell flows to trace. Based on code search, nonzero wallet changes in these business paths are accompanied by a `LedgerService.record` call in the same transaction. `WalletService.get` can create an all-zero row without ledger entries, which does not represent an opening monetary balance.

### Negative-balance and concurrency protection

PostgreSQL `CHECK` constraints prevent negative available/reserved balances. Withdrawal creation additionally compares available balance with the requested amount while the wallet row is locked (`WithdrawalService.create`). `WalletService.ensure` uses `SELECT ... FOR UPDATE`, serializing same-wallet operations. Payment settlement also locks the payment row before wallet locking; withdrawal settlement/return locks the withdrawal row and then the wallet row.

Wallet mutations and their ledger entries are enclosed in PostgreSQL transactions in `PaymentService.confirm`, `WithdrawalService.create`, `adjustment`, `finish`, and `returned`. The external PSP/payout calls are not inside those wallet/ledger transactions. The check constraints remain a final guard against negative persisted balances.

## Phase 3: Ledger and Financial Records

### Ledger model

There is an independent `ledger_entries` table and a `LedgerService`, defined by `src/database/migrations/1763000000000-InitialSchema.ts` and `src/ledger/ledger.service.ts` respectively. Each ledger row stores:

- `id`, `transaction_id` (UUID grouping related rows)
- `account_code`, optional `related_user_id`
- `reference_type`, `reference_id`
- positive `amount NUMERIC(20,6)`, `currency`
- `entry_type` (`DEBIT` or `CREDIT`)
- `created_by_type`, `created_by_id`, `description`, `created_at`

The schema constrains account codes to `USER_WALLET_AVAILABLE`, `USER_WALLET_RESERVED`, `PSP_CLEARING`, `PAYOUT_CLEARING`, and `ADJUSTMENT_CLEARING`. Currency is `IRR` or `USDT`. There is no `asset` column; `currency` is the asset discriminator. There is no `direction` column by that name; direction is represented by positive amount plus `entry_type`. References are two string fields, not a foreign key to a reference/order table.

`LedgerService.record(manager, input)` converts decimal strings to scaled `BigInt` units, requires at least two entries, and checks debit/credit totals per currency before inserting rows with a shared `transaction_id`. It stores positive amounts, never signed negative amounts. PostgreSQL has a trigger that rejects ledger UPDATE and DELETE. There is no deferred database constraint that independently enforces transaction balance; this is an application check, as noted in `docs/adr/001-double-entry-ledger.md`.

### Coverage, statuses, and duplicate protection

There is no status field on a ledger entry or ledger transaction. Workflow statuses belong to `payments` (`PENDING`, `PAYMENT_INITIATED`, `VERIFYING`, `SUCCEEDED`, `FAILED`) and `withdrawals` (`PENDING`, `PROCESSING`, `UNKNOWN`, `SUCCEEDED`, `FAILED`, and, after the second migration, `RETURNED`). These statuses are not used to reverse ledger rows; financial effects are recorded as additional debit/credit entries.

An initial zero wallet created by `WalletService.get` has no ledger row. The production code has no nonzero opening-balance import/seed operation. Tests seed wallets and explicitly record test opening-balance ledger entries. Therefore, a wallet that was populated manually or imported with a nonzero balance outside the application cannot be reconstructed reliably from the current ledger alone: there is no opening-balance event or external source of truth in the schema.

Normal API paths have idempotency and/or state-transition guards, but the ledger table does not itself prevent a duplicate financial event. `ledger_entries.id` is the only unique key for ledger rows; indexes on `transaction_id` and `(reference_type, reference_id)` are nonunique. There is no unique constraint for a reference/account/entry combination. `idempotency_keys` has a unique `(scope, key)` constraint (`IdempotencyService.run`), while payments additionally have unique `order_id` and a partial unique index on non-null PSP token; withdrawals have a unique provider request ID. Payment terminal-state checks under a row lock and withdrawal terminal-state checks under a row lock protect their service settlement paths. These safeguards do not make arbitrary direct ledger insertion or a distinct idempotency key an impossible duplicate at the schema level.

### Recalculation possible from current rows

For each wallet and currency, the current ledger representation supports a net balance per wallet bucket:

`net(bucket) = SUM(CREDIT amounts) - SUM(DEBIT amounts)`

Use only the wallet liability accounts and group by `related_user_id` and `currency`:

- `USER_WALLET_AVAILABLE` net should match `wallets.available_balance`.
- `USER_WALLET_RESERVED` net should match `wallets.reserved_balance`.

Do not include `PSP_CLEARING`, `PAYOUT_CLEARING`, or `ADJUSTMENT_CLEARING` in the customer wallet balance; those are counter-accounts. Use SQL `NUMERIC` aggregates (or preserve decimal strings) rather than JavaScript floating-point values.

The requested discrepancy object does not identify whether a discrepancy is in available or reserved funds. Comparing only `available + reserved` to the sum of the two wallet ledger accounts can miss an offsetting error between buckets. For a useful reconciliation, either add a `balanceType` field (`available`/`reserved`) to each discrepancy while keeping `asset` as `IRR`/`USDT`, or explicitly accept that the output compares only total wallet balance and cannot diagnose bucket misclassification.

## Phase 4: Gold Buy/Sell Flow and Existing Financial Flows

### Gold buy/sell

There are no gold controllers, buy/sell services, order schemas, gold balances, or gold transaction tests in this repository. Therefore no code-backed buy/sell sequence, Order creation point, or crash behavior can be reported. This is absence in the inspected source tree, not evidence about a separate external service.

### Deposit (closest existing inbound flow)

`PaymentController.create` (`src/payment/payment.controller.ts`) calls `PaymentService.create`. That service runs the endpoint operation under `IdempotencyService.run`, validates the amount/currency, inserts a `payments` row in `PENDING`, calls the PSP outside a database transaction, then updates token/status to `PAYMENT_INITIATED`. A callback or `/deposits/:id/verify` reaches `PaymentService.confirm`: provider status and verification calls happen before its database transaction; inside the transaction it locks the payment row, exits if already terminal, locks/ensures the wallet, credits available balance, records the double-entry ledger rows, and sets payment status. Thus wallet credit, ledger write, and terminal payment status are atomic together. The earlier payment-row insertion and PSP initiation are not in that transaction. A crash between steps can leave a pending payment or a provider-side operation requiring callback/retry/recovery; code does not guarantee the exact outcome of a process crash during an external call.

### Withdrawal (closest existing outbound flow)

`WithdrawalController.create` validates the IBAN then calls `WithdrawalService.create`. Within idempotency handling, the service validates the amount, minimum, cooldown, and daily limit; in one database transaction it locks the wallet, checks available funds, inserts a pending withdrawal, moves available funds to reserved, and writes the reserve ledger entries. After commit it calls `process`, which claims the row as `PROCESSING` and calls the payout provider outside a wallet/ledger transaction. A known success or failure is applied by `finish`, which locks the withdrawal and wallet and atomically adjusts balances, writes settlement/release entries, and updates status. A pending/unknown external result preserves the reservation. `verify` and `recover` can re-check/retry provider state. A `RETURNED` event calls `returned`, which either releases an outstanding reservation or writes a compensating available-balance credit after a previously settled success, then marks the withdrawal returned.

The transactional wallet/ledger/status writes are guaranteed by the `DataSource.transaction` callbacks and row locks in the code. Provider success or failure itself is external and cannot be guaranteed by source inspection. `docs/adr/004-payout-integration.md` notes that payout calls are outside the database transaction and there is no transactional outbox.

### Manual adjustment

`WithdrawalController.adjustment` calls `WithdrawalService.adjustment`. `WalletService.ensure` locks the wallet; the adjustment credits available balance and records paired adjustment-clearing/user-wallet ledger entries in one transaction. The adjustment endpoint is idempotent by scope/key.

## Phase 5: Financial Precision and Data Types

- Fiat amounts are PostgreSQL `NUMERIC(20,6)` in wallet, ledger, payment, and withdrawal tables. IRR wallet balances are constrained to whole units; repository documentation identifies these API/database units as Toman. USDT may have six fractional digits.
- The database stores ledger and balance amounts as exact `NUMERIC`; TypeScript reads amounts as strings. `src/common/money.ts` has `toUnits` and other fixed-scale helpers using `BigInt`; `LedgerService.record` performs its debit/credit comparison with `BigInt`. SQL balance updates use PostgreSQL numeric arithmetic.
- There is no gold-weight field or data type to report.
- MongoDB `Decimal128` is not used. `decimal.js` is not a dependency. No other decimal arithmetic package appears in `package.json`; exact arithmetic is implemented with PostgreSQL `NUMERIC` and TypeScript `BigInt`/decimal strings.

## Read-only Reconciliation Implications

The schema provides enough data to compare currently recorded available/reserved balances against their respective ledger account nets for wallets whose entire opening history is represented. It does not provide an opening-balance source for externally/manual seeded nonzero wallets, nor does the requested five-field result distinguish available from reserved discrepancies.

A reconciliation operation should be implemented as reads over `wallets` and `ledger_entries` only. In particular, `WalletService.get` is not suitable for a strictly read-only reconciliation because it can insert a wallet row. A database read-only transaction/consistent snapshot would make the comparison clearer and internally consistent while ensuring the feature cannot update wallet or ledger data. The reconciler should report discrepancies only; no correction mechanism exists in this analysis or should be inferred from the current services.
