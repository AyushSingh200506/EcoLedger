# Invoice identity migration v1

This is an explicit maintenance operation. Stop application writers before
starting. MongoDB workers coordinate through a durable lease with a monotonically
increasing fencing token. A transaction writes the lease and the protected
document together for every journal or activity write. MongoDB must be a replica
set or mongos supporting transactions; standalone servers are rejected.

Index builds cannot be fenced inside a MongoDB transaction. Before building
indexes, the worker enters a non-expiring DDL barrier. A failed or uncertain
index build leaves the barrier in place for manual reconciliation. Never
clear it merely because a lease expired.

Supply MONGODB_MIGRATION_URI and MONGODB_MIGRATION_DB through the approved
secret/configuration mechanism. Back up the database and run read-only
diagnostics first. Use a narrowly scoped maintenance account with permission
to read and update activities, write the migration journal and lease, and
create and inspect all required runtime indexes.

    node backend/scripts/migrateInvoiceIdentity.js --apply

Start backend instances only after the command succeeds. Startup checks the
completed version, idle ownership and actual required index definitions.
Runtime startup never acquires a lease or builds indexes. If a worker crashes
outside the DDL barrier, rerun the command after lease expiration; the new
owner receives a higher fencing token and rescans the data. A stale worker
cannot commit protected writes after takeover.

For an offline local JSON database, back up the file, stop all other processes
using it, and use

    node backend/scripts/migrateInvoiceIdentity.js --local --file <path.json> --apply --single-owner

For a stuck DDL barrier, stop and confirm termination of the old worker and
reconcile any server-side index builds with a database administrator. Inspect
the actual indexes and journal before an authorized administrator resets the
lease to idle. Never automatically reset a DDL barrier. Rerun the migration
and require successful verification before starting the application.

The versioned journal records the phase, checkpoint and verification result.
After interruption, retain the journal and rerun the same command with exclusive
ownership. Every retry rescans from the beginning. Conflicts require manual
review and a new run after approved correction. Processed count records
acknowledged checkpoints and may undercount a write whose acknowledgement was
lost. Index creation is retried independently of completed normalization.

Local mode stores the journal and logical index declaration in the JSON file.
It verifies duplicates by scanning; the declaration is not a database-enforced
index. Atomic file replacement depends on filesystem guarantees. Back up and
stop all processes using the file. Do not run the migration through startup
or the diagnostic command. Local mode has no distributed lease or multi-process
safety. In-memory test stores are ephemeral and do not require a migration.
