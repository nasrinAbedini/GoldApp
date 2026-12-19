# Bezix Wallet Backend

NestJS and TypeScript wallet backend using MongoDB transactions on a replica set. MongoDB is the application database. Monetary balances and ledger amounts use BSON `Decimal128`; application comparisons use fixed scale `BigInt` helpers.

## Architecture

The active modules include Users, Wallet, Ledger, Idempotency, and read-only Reconciliation. Phase 2 user provisioning creates canonical IRR and GOLD wallets atomically. `LedgerService.recordTransaction` appends canonical Decimal128 entries inside the caller's MongoDB transaction and validates balanced debit/credit totals independently per asset. Existing legacy IRR/USDT wallet operations retain their compatibility ledger writer. Database transactions require a writable replica-set member.

The reconciliation endpoint compares canonical IRR/GOLD and legacy IRR/USDT wallet balances with ledger-derived available and reserved balances. It uses exact decimal arithmetic, includes wallet-only and ledger-only pairs, and performs no writes or automatic corrections. A positive canonical available balance without an opening-balance credit is explicitly marked `MISSING_OPENING_BALANCE`.

## Start locally

```bash
cp .env.example .env
docker compose up -d --build
```

API documentation is available at `http://localhost:3000/docs`.

## Configuration

See `.env.example`. The application uses `MONGODB_URI`, optional `MONGODB_DATABASE`, and `MANAGER_TOKEN`.

`INITIAL_USERS` is a JSON array used by the repeatable seed command. Each entry supplies a stable UUID, name, and decimal-string IRR/GOLD available balances. Copy the example values and replace the sample identity before running:

```bash
npm run seed
```

The seed creates missing users and wallets in per-user transactions. Re-running it does not overwrite existing wallet balances.

Input DTOs are under feature `dto/input/` directories and output DTOs under `dto/output/`. Jest has separate unit and integration configurations.

## Tests

Database integration tests run only against the dedicated `mongo-test` replica set at `mongodb://mongo-test:27017/bezix_wallet_test?replicaSet=rs0`. The test suites reject missing or non-test URIs. They never use the application `mongo` service. The replica set is started and initialized by its Compose health check; `test-runner` waits for it to become healthy.

```bash
docker compose --profile test build test-runner
docker compose --profile test run --rm test-runner npm run test:all
```

`test-runner` starts `mongo-test` and waits for its replica-set health check. To run a narrower suite, use `docker compose --profile test run --rm test-runner npm run test:unit`, `... npm run test:integration`, or `... npm run test:financial-integration`. `npm run test:unit` runs unit tests; `npm run test:integration` runs schema, database, provisioning, and ledger replica-set tests; `npm run test:financial-integration` runs financial and reconciliation replica-set tests; `npm run test:all` runs every `*.spec.ts` test exactly once. No end-to-end test files are currently present. These commands do not remove or recreate MongoDB volumes. The application liveness and MongoDB readiness endpoints are `GET /health/live` and `GET /health/ready`.

## API endpoints

| Method | Endpoint                           | Description                                    |
| ------ | ---------------------------------- | ---------------------------------------------- |
| GET    | `/wallets/:userId`                 | Read IRR and GOLD available/reserved balances  |
| GET    | `/wallets/:userId/ledger`          | Read ledger history                            |
| POST   | `/users`                           | Provision a user and their IRR/GOLD wallets    |
| GET    | `/users/:userId/wallets`           | Read both canonical wallets                    |
| GET    | `/users/:userId/wallets/:asset`    | Read one canonical wallet (`IRR` or `GOLD`)    |
| POST   | `/internal/adjustments`            | Apply an idempotent wallet adjustment          |
| GET    | `/internal/reconciliation/wallets` | Read-only wallet and ledger discrepancy report |
| POST   | `/orders/buy`                      | Buy a GOLD quantity at the server-controlled IRR price |
| POST   | `/orders/sell`                     | Sell a GOLD quantity at the server-controlled IRR price |
| GET    | `/orders/:orderId?userId=:userId`  | Read an order status and state transitions     |

Both trading requests accept only `userId` and a positive decimal-string
`goldAmount` in grams. BUY and SELL use the shared fixed price
`95000000` IRR per gram; clients cannot provide a price or an IRR amount.
Each request requires exactly one `Idempotency-Key` header.

```bash
curl -X POST http://localhost:3000/orders/buy \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: buy-001' \
  -d '{"userId":"3fa85f64-5717-4562-b3fc-2c963f66afa6","goldAmount":"0.01"}'

curl -X POST http://localhost:3000/orders/sell \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: sell-001' \
  -d '{"userId":"3fa85f64-5717-4562-b3fc-2c963f66afa6","goldAmount":"0.01"}'
```
