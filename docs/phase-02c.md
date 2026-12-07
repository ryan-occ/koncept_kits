# Phase 02C — Interrupted generation recovery

The latest job has a database-clock lease (120 seconds), renewed at 20-second
intervals and immediately before provider dispatch. Expired leases cannot be
renewed or used to update progress. Recovery scans at startup, periodically,
and on build access; it serializes with build admission and atomically marks
unfinished items interrupted. Legacy unfinished rows without leases are
treated as interrupted. No automatic provider replay occurs.

Job output and preparation writes are fenced by ownership and lease using a
short database transaction with a generation row lock. No provider calls
occur inside that transaction. In-flight provider calls receive an abort
signal when ownership is lost, but cancellation cannot guarantee that a
provider did not charge. Returned provider usage is recorded independently
of output fencing.

Existing saved outputs remain in storage on recovery. If a process dies
between saving an output and updating progress, that item can conservatively
appear interrupted despite its saved output; review the output before retrying.
Fresh full drawing generation retains existing replacement semantics.
Recovery itself never replaces a set. Retry UX and atomic per-item accounting
are follow-up work. Do not deploy until Phase 02F.

Tests exercise deterministic memory expiry, stale writes, late mock provider
responses and concurrent recovery against isolated PostgreSQL. A simulated
late result is not a real infrastructure outage test. No automatic retries
or external provider idempotency guarantee are introduced here.
