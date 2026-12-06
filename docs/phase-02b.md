# Phase 02B — Atomic admission and ownership

Generation requests and ordinary build mutations share per-build admission
locks (transaction-scoped PostgreSQL advisory lock, in-memory equivalent).
Locks span validation and preparation, not the entire generation. The initial
snapshot is atomically claimed before drawing-set replacement or note changes.
Only the UUID owner can update a running snapshot; terminal snapshots cannot
be rewritten by stale owners. Existing active snapshots without owner tokens
remain blocked, rather than being silently taken over.

This is not a renewable lease or a recovery implementation. No timeout or
automatic takeover is introduced. A dropped database lock connection during
admission is a remaining failure mode; runtime recovery, connection-loss
handling, global budget reservations, and durable retry policy are later work.
Do not deploy this intermediate phase.

Tests use synthetic builds and mock AI, including concurrent Studio instances,
independent database connections, owner fencing, restart persistence and
one expected set of image requests. CI uses disposable PostgreSQL.
