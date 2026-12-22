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
