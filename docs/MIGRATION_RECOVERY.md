# Partial migration recovery

This is an operator procedure, not permission to change production. The current
hotfix was rehearsed only on disposable loopback MariaDB. Migrations 013, 014 and
015 are already applied in production; do not rerun, edit or replace them.

## Normal failure handling

MySQL/MariaDB DDL commits implicitly. A failed SQL file can leave earlier ALTER
statements committed even when its `schema_migrations` row is absent. Transaction
rollback is not a recovery mechanism for these changes.

The runner now writes `schema_migration_attempts(name,checksum,started_at)` before
executing pending DDL. It records the original migration checksum in the ledger
after successful DDL, then removes the attempt marker. An unfinished attempt
blocks another run with `MIGRATION_RECOVERY_REQUIRED`. The marker also survives
process termination or loss of the database connection. Pending customer
migrations are checked for known unrecorded columns/indexes, so partial 013-015
changes from the older runner are blocked even without an attempt marker.

This adds runner metadata only when applying pending migrations. An installation
already current through 015 skips those migrations without needing this table.
Application readiness still verifies the unchanged migration ledger/checksums.

## Operator procedure

1. Stop writes and retain the failed release, original SQL files, migration output,
   a fresh incident backup and the verified pre-migration backup. Do not blindly
   run `db:migrate` again or delete the attempt marker to bypass the guard.
2. Inspect `schema_migrations`, `schema_migration_attempts` if present, database
   version and `SHOW CREATE TABLE` for every affected table. Inspect columns,
   nullable/default/generated expressions, indexes, check constraints and foreign
   keys. Compare against the exact immutable SQL and its original checksum.
3. Establish the exact committed statement boundary. If it is uncertain, or any
   statement was only partially realized/incompatible, restore the verified
   backup into an isolated database and rehearse recovery there first. Prefer
   restoration over guessing or destructive column changes. Coordinate recovery
   of writes accepted after the backup; never silently discard newer data.
4. Choose one reviewed path:
   - Restore the complete pre-migration backup/schema and ledger into the intended
     recovery target. Verify consistency and clear only the matching failed
     attempt after proving that none of its changes remain; then retry normally.
   - Complete only missing statements, copied verbatim from the original file.
     Do not replay completed ALTERs. After verifying the entire file's intended
     schema and data preservation, insert its original name/checksum into the
     ledger. Clear only that migration's matching attempt marker. If a ledger row
     already exists, verify its checksum rather than inserting a duplicate.
5. Run schema/checksum verification and application tests on the recovered clone.
   Verify customer IDs, credentials/statuses, addresses, default constraints,
   normalized phones and order relationships. Inspect all remaining attempt rows;
   a ledger/marker mismatch requires review, not silent cleanup.
6. Obtain separate approval before any production recovery. Preserve the backup
   and inspection evidence. Resume writes only after migration ledger, physical
   schema and matching application release agree.

## Rehearsed 014 example

The isolated integration test deliberately interrupts 014 after its first users
ALTER. It verifies that the users columns committed, the 014 ledger row is absent,
and retries are blocked. It also removes the test marker to reproduce an older
runner failure and confirms structural detection still blocks a retry.

The test inspects the exact boundary, applies only the remaining user_addresses
and signup_verifications statements from the unchanged file, verifies nullable
columns/indexes/foreign keys, reconciles the original checksum and runs 015.
It verifies preserved IDs/phone data, full schema readiness and safe subsequent
skipping. No original migration file or checksum is changed.

## Recovery for 028_order_billing_address.sql

This migration contains one `ALTER TABLE` statement. If it fails with `Duplicate
column name 'billing_address'`, the column exists but the migration ledger may not
record it. Do not retry or drop the column. First inspect the live schema and both
ledgers in the same database selected by the backend `.env`:

```sql
SHOW CREATE TABLE account_orders;

SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE,
       COLUMN_DEFAULT, ORDINAL_POSITION
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'account_orders'
  AND COLUMN_NAME IN ('shipping_address', 'billing_address')
ORDER BY ORDINAL_POSITION;

SELECT name, checksum FROM schema_migration_attempts
WHERE name = '028_order_billing_address.sql';

SELECT name, checksum FROM schema_migrations
WHERE name = '028_order_billing_address.sql';
```

Only if `billing_address` is nullable JSON (on MariaDB, the JSON alias may be
reported as `LONGTEXT` but `SHOW CREATE TABLE` must show its JSON validation
constraint), is positioned after `shipping_address`, the attempt row exists with
the checksum below, and the migration ledger row does not, reconcile the
already-completed DDL. The checksum is for this migration file after the runner's
newline normalization; if the attempt checksum differs, stop. This does not rerun
or alter DDL:

```text
1ffb84eecc01ff9795a56ebf80637879cdb987cccd413193c6932582c456115b
```

```sql
START TRANSACTION;

INSERT INTO schema_migrations (name, checksum)
SELECT a.name, a.checksum
FROM schema_migration_attempts AS a
WHERE a.name = '028_order_billing_address.sql'
  AND a.checksum = '1ffb84eecc01ff9795a56ebf80637879cdb987cccd413193c6932582c456115b'
  AND NOT EXISTS (
    SELECT 1 FROM schema_migrations AS m WHERE m.name = a.name
  );

DELETE FROM schema_migration_attempts
WHERE name = '028_order_billing_address.sql'
  AND EXISTS (
    SELECT 1 FROM schema_migrations AS m
    WHERE m.name = '028_order_billing_address.sql'
      AND m.checksum = schema_migration_attempts.checksum
  );

COMMIT;
```

Then run `npm run db:status`. It must report 028 as applied with no pending
migrations. If the structure, attempt row, checksum, or ledger differs from the
conditions above, stop and investigate; do not run the reconciliation SQL.

Run all DB suites with `node scripts/test-local-integration.js` while the dedicated
disposable MariaDB is listening on `127.0.0.1:33317`. This runner never loads `.env`,
overrides DB settings to loopback and drops only its own named test database.
Do not use the existing production-connected npm integration command for local QA.


## Local hotfix verification and future release order

The local suites cover customer list/search/filter/export, editing and canonical
mobile uniqueness, billing/shipping defaults, private notes/audit data, profile
summaries, customer-scoped history/invoices, website signup/password/Google login,
verified offline activation and checkout. Security barriers force the original
race ordering rather than relying on timing sleeps. Rejected checkouts are checked
for zero order/item writes and unchanged product price/availability.

Before any separately approved hotfix release:
1. Verify every already-applied migration file still matches the deployed checksum;
   resolve any pre-existing local drift. Do not deploy a whitespace-edited history file.
2. Review this local diff and passing unit, integration, UI, lint and build checks.
3. Take a fresh protected backup and identify the previously deployed release.
4. Deploy the backend security fix, verify readiness and authenticated local-to-staging
   regression scenarios, then deploy the frontend navigation/request fix.
5. No application migration is needed for this hotfix. Do not rerun/recover 013-015;
   runner attempt metadata is created only for future pending migrations.
6. Smoke-test permitted sign-in/checkout plus admin profile/list/editor/invoices.
   Monitor 401/403 and database errors; use a reviewed application rollback if needed.

Manual local review: cancel a sidebar navigation while notes are dirty and verify
that the same profile/draft remains; then discard and verify one confirmation.
Save notes and verify navigation has no warning; during save navigation must wait.
Open Edit in StrictMode and verify one detail request; retry a failed request and
switch records while a prior response is pending. Check desktop/mobile layouts and
native PDF print preview. External Google consent and native printer behavior remain
manual browser checks; no production smoke test is authorized during local QA.

## Recovery for 035_customer_type.sql

This migration stopped because `users.customer_type` already exists. The failed
`ALTER TABLE` can leave the column in place without adding the check constraint
or applying the backfill. Do not drop the column, edit migration 035, or delete
its attempt marker just to unblock the runner. First confirm phpMyAdmin is
connected to the same database configured in the backend `.env`.

Run these read-only checks:

```sql
SHOW CREATE TABLE users;

SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_TYPE,
       IS_NULLABLE, COLUMN_DEFAULT, ORDINAL_POSITION
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'users'
  AND COLUMN_NAME IN ('registration_source', 'customer_type')
ORDER BY ORDINAL_POSITION;

SELECT tc.CONSTRAINT_NAME, cc.CHECK_CLAUSE
FROM information_schema.TABLE_CONSTRAINTS AS tc
JOIN information_schema.CHECK_CONSTRAINTS AS cc
  ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
 AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
WHERE tc.CONSTRAINT_SCHEMA = DATABASE()
  AND tc.TABLE_NAME = 'users'
  AND tc.CONSTRAINT_TYPE = 'CHECK';

SELECT registration_source, customer_type, COUNT(*) AS row_count
FROM users
GROUP BY registration_source, customer_type
ORDER BY registration_source, customer_type;

SELECT name, checksum FROM schema_migration_attempts
WHERE name = '035_customer_type.sql';

SELECT name, checksum FROM schema_migrations
WHERE name = '035_customer_type.sql';
```

The immutable migration checksum is:

```text
f89b99891bd5e9910b5e5aee57a1995bb0ac22713fc7f676564f11e2fbff6fea
```

Proceed only if the attempt row has exactly that checksum, there is no ledger
row for 035, `customer_type` is nullable `VARCHAR(3)` immediately after
`registration_source`, and every existing value is NULL, `B2B`, or `B2C`. If
any condition differs, stop and inspect the actual source of the column and
data before changing anything.

If the column is correct but the check constraint is missing, add it only after
the value check above succeeds:

```sql
ALTER TABLE users
  ADD CONSTRAINT customer_type_valid
  CHECK (customer_type IS NULL OR customer_type IN ('B2B', 'B2C'));
```

If the check already exists, verify its clause permits only NULL, `B2B`, and
`B2C`; do not add a duplicate constraint. Then fill only unset values so any
valid admin choices already stored are preserved:

```sql
UPDATE users
SET customer_type = CASE registration_source
  WHEN 'Website' THEN 'B2C'
  WHEN 'Admin' THEN 'B2B'
  ELSE NULL
END
WHERE customer_type IS NULL;
```

After verifying the schema and backfill, reconcile the runner metadata with the
original checksum. This does not rerun migration DDL:

```sql
START TRANSACTION;

INSERT INTO schema_migrations (name, checksum)
SELECT a.name, a.checksum
FROM schema_migration_attempts AS a
WHERE a.name = '035_customer_type.sql'
  AND a.checksum = 'f89b99891bd5e9910b5e5aee57a1995bb0ac22713fc7f676564f11e2fbff6fea'
  AND NOT EXISTS (
    SELECT 1 FROM schema_migrations AS m WHERE m.name = a.name
  );

DELETE FROM schema_migration_attempts
WHERE name = '035_customer_type.sql'
  AND checksum = 'f89b99891bd5e9910b5e5aee57a1995bb0ac22713fc7f676564f11e2fbff6fea'
  AND EXISTS (
    SELECT 1 FROM schema_migrations AS m
    WHERE m.name = '035_customer_type.sql'
      AND m.checksum = schema_migration_attempts.checksum
  );

COMMIT;
```

Finally run `npm run db:status`; it should report 035 applied and no pending
migrations. If the insert affects zero rows or either ledger/checksum differs,
stop and review the results instead of deleting another marker or rerunning the
migration. Since MySQL/MariaDB DDL commits implicitly, take a fresh backup and
follow the production recovery approval process before applying any repair to a
production database.

## Recovery for 036_order_classification.sql

MariaDB rejects the original `ALTER TABLE ... DROP CHECK` clause. The preceding
`DROP TRIGGER` is a separate DDL statement and may already have committed before
the error. The migration is corrected to use MariaDB's `DROP CONSTRAINT` syntax
and `DROP TRIGGER IF EXISTS`, so it can safely continue from that exact boundary.

First take a fresh database backup and confirm phpMyAdmin is connected to the
same database as the backend `.env`. Run these read-only checks:

```sql
SELECT DATABASE() AS selected_database, VERSION() AS server_version;

SHOW CREATE TABLE account_orders;
SHOW TRIGGERS LIKE 'account_orders';

SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT,
       ORDINAL_POSITION
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND ((TABLE_NAME = 'account_orders'
        AND COLUMN_NAME IN ('order_type', 'sales_org', 'customer_group', 'customer_type'))
       OR (TABLE_NAME = 'users' AND COLUMN_NAME = 'customer_group'))
ORDER BY TABLE_NAME, ORDINAL_POSITION;

SELECT tc.CONSTRAINT_NAME, cc.CHECK_CLAUSE
FROM information_schema.TABLE_CONSTRAINTS AS tc
JOIN information_schema.CHECK_CONSTRAINTS AS cc
  ON cc.CONSTRAINT_SCHEMA = tc.CONSTRAINT_SCHEMA
 AND cc.CONSTRAINT_NAME = tc.CONSTRAINT_NAME
WHERE tc.CONSTRAINT_SCHEMA = DATABASE()
  AND tc.TABLE_NAME = 'account_orders'
  AND tc.CONSTRAINT_TYPE = 'CHECK';

SELECT name, checksum FROM schema_migration_attempts
WHERE name = '036_order_classification.sql';

SELECT name, checksum FROM schema_migrations
WHERE name = '036_order_classification.sql';
```

The recovery below is valid only when all of these facts are confirmed:

- The 036 attempt row exists and the 036 migration ledger row does not.
- Migration 017 is recorded as applied.
- `account_orders_channel_valid` still exists and permits the prior channel
  values (`Online`, `Offline`, `Unverified`).
- The immutable-channel trigger may be present or absent. The corrected
  migration uses `DROP TRIGGER IF EXISTS`, and its retry guard allows either
  state because no later 036 DDL ran.
- None of the new 036 columns (`order_type`, `sales_org`, `customer_group`,
  `customer_type`) exist on `account_orders`, and `users.customer_group` does
  not exist.

If any item differs, stop and inspect the exact committed boundary. Do not edit
the attempt or migration tables manually. The migration runner now recognizes
only this verified 036 pre-migration schema. `npm run db:status` remains
read-only and reports the attempt as recoverable; it can still exit with a
pending-migrations status. From the backend checkout containing the corrected
`036_order_classification.sql`, run:

```powershell
npm run db:migrate
npm run db:status
```

The migration runner rechecks the schema under its migration lock, clears only
the exact 036 attempt marker after that check passes, then recreates the
immutable-channel trigger, adds and backfills reporting fields, and records the
corrected checksum only after the whole migration succeeds. After success,
`npm run db:status` should show 036 as applied with no pending migrations. If
migration fails again, preserve the new attempt marker and repeat inspection;
do not delete it without identifying which DDL committed.
