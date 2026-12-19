# Current system design

This document describes the active source in this checkout after scope reduction.

## Modules

- **Database** connects Mongoose to MongoDB, verifies replica-set availability, registers the active schemas, and establishes collection validators and indexes.
- **Wallet** reads balances and ledger history, applies idempotent adjustments, and provides transactional reserve and release operations.
- **Ledger** records balanced debit and credit entries with exact decimal amounts.
- **Idempotency** protects wallet adjustment requests from duplicate execution.
- **Reconciliation** compares recorded available and reserved balances with ledger-derived balances and returns discrepancies without writes.
- **Orders** are represented by BUY/SELL schema definitions, provider request IDs, and recovery-capable statuses. This checkout does not contain order processing services.

Wallet balance changes and their corresponding ledger entries run in a MongoDB transaction. Reserve and release use conditional balance updates, preventing available or reserved balances from becoming negative.

## Persistence

The active database setup creates and validates `users`, `wallets`, `ledger_entries`, `orders`, and `idempotency_keys`. Existing collections and their historical documents are not dropped as part of application startup.

The canonical data model supports IRR/GOLD wallets and BUY/SELL orders. This checkout does not contain buy/sell operation services.

## Reconciliation

`GET /internal/reconciliation/wallets` is read-only. It scans available and reserved wallet buckets, calculates the corresponding balance from ledger entries, and reports differences as decimal strings. It does not create wallets, write ledger entries, or correct balances.

## API

- `GET /wallets/:userId`
- `GET /wallets/:userId/ledger`
- `POST /internal/adjustments`
- `GET /internal/reconciliation/wallets`

Wallet, ledger, and reconciliation DTOs follow the separate input/output directory convention.
