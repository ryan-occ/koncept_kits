# Phase 02A — Generation snapshots

This additive migration stores the latest job snapshot per build in generation_jobs.
The API shape stays unchanged. The initial snapshot is persisted before AI work;
parallel progress writes are serialized within the executing Studio. Build deletion
cascades to its snapshot. A fresh Studio can read existing job status without
restarting or repeating any AI request.

This is not a distributed queue or an execution lease. An interrupted job remains
unfinished and blocks ordinary build mutations. Do not deploy this intermediate
phase: atomic ownership, recovery, retry limits, and multi-instance verification
are required in later Phase 02 steps. A database outage can leave the last durable
snapshot behind actual work; no automatic retry is attempted here.

Verification uses mock AI only. The PostgreSQL integration test is opt-in via
KONCEPT_TEST_DATABASE_URL and accepts only the dedicated local koncept_test
database; CI supplies a disposable PostgreSQL service. No production credentials
are needed. Existing drawings, renders and configuration are not migrated or
rewritten by the new table.
