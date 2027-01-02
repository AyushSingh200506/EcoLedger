# Business-data initialization

Backend startup checks the completed invoice migration, idle migration ownership
and required indexes. It does not deploy factors, create demo data or recover
pending calculations. Summary reads do not trigger recovery. Normal authorized
business writes can still calculate their own activities.

## Operational sequence

1. Back up the target database and verify the target name and permissions.
   Use a transaction-capable MongoDB replica set or mongos. Stop application
   writers during initial deployment and factor changes.
2. Run the explicit invoice migration as described in
   [invoice-migration.md](invoice-migration.md). Resolve any DDL barrier or
   migration review findings before continuing.
3. Supply the target MONGODB_URI through the approved secret mechanism and run
   `node backend/scripts/initializeBusinessData.js factors --apply`.
   The pinned version and manifest digest must agree. The operation records
   publication and verification in one transaction. Retry after interruption;
   previous active factors remain visible until the transaction commits. Existing
   factor versions and provenance remain in history. An unverified-to-verified
   transition stops for review. A changed manifest requires a new reviewed
   version and digest.
4. Start backend instances after migration and factor verification. MongoDB
   startup rejects missing, incomplete or mismatched factor deployments,
   including extra active codes outside the pinned manifest. Review and
   reconcile custom active factors before deployment.
   When needed, run
   `node backend/scripts/initializeBusinessData.js recover --organization <24-hex-id> --apply`.
   Recovery is scoped to one organization and uses the local calculation
   algorithm with active factors. It fills missing or pending calculations,
   preserves settled results, and can be retried. It requires a completed
   factor deployment. Review missing-factor and invalid-input results separately.

For development only, set NODE_ENV=development and DEMO_MODE=true, set
ECOLEDGER_DEMO_DATABASE to the exact target database name ending in `_dev`,
`_development` or `_test`, and run
`node backend/scripts/initializeBusinessData.js demo --apply`.
It does not calculate activities. Run factor deployment and scoped recovery
separately if needed. The demo endpoint only signs into an existing demo account.
Never use demo credentials or this command against production data.

## Permissions and recovery

The migration account needs the permissions listed in the invoice migration
guide. The business initialization account needs read access to migration and
index metadata and read/write access to the ownership and business-operation
collections. Factor deployment also needs read/write access to emission factors.
Recovery needs read access to organizations and factors and read/write access to
activities and calculations. Demo initialization additionally needs
read/write access to users, organizations and activities. Scope credentials to the target
database and do not put connection strings on the command line.

Each operation acquires a renewable, fenced MongoDB lease. A competing worker
fails; after a crash, retry after lease expiration. Protected writes and
checkpoints share a transaction with the fencing check. Inspect the operation
journal and resolve conflicts before retrying. The current runner commits the
entire pinned manifest and journal together. An incomplete journal from the
older per-factor runner requires an explicit retry and verification before
startup. Drain older backend instances before upgrading so they cannot read
legacy partial deployments. Local JSON and standalone MongoDB
do not provide these transaction guarantees and are unsupported by these
commands. Startup still supports separately prepared local JSON for development.

For an offline, already-migrated local JSON development database containing a
single verified `owner@abcmanufacturing.com` demo owner and matching organization,
stop all processes using the file, back it up, set `NODE_ENV=development` and
`DEMO_MODE=true`, and run:

    node backend/scripts/initializeBusinessData.js demo --local --file <path.json> --apply --single-owner

This records the `demo-company-v1` authorization journal atomically without
modifying activities or factors, refuses unmigrated or conflicting state, and is
idempotent on repeat runs. Never use demo initialization in staging or production.
