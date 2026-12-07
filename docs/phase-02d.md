# Phase 02D — Controlled retries

The OpenAI SDK uses maxRetries: 0. Timeout/connection failures are uncertain;
provider cancellation does not prove absence of billing. There is no automatic
replay of generation jobs. Quota, rate-limit and configuration errors pause
new image dispatches in the current job; already dispatched parallel calls can
still finish. Text specification requests are skipped when no eligible parts
remain and propagate provider limit errors during generation.

POST /api/builds/:id/jobs/retry accepts retryId, startedAt, items and confirm:true.
The latest terminal job, drawing-set identity, configuration signature,
approval timestamp, and selected failed items are checked under build admission
locking. Each accepted retry rotates its identifier, persists counters before
AI work, and preserves unselected failures and existing outputs. A maximum of
two explicit retries per item applies within the current retry sequence,
including accepted attempts that later fail or are interrupted. It is not a
global lifetime limit: a deliberate fresh generation/redraw/render starts a
new sequence. Existing ordinary generation routes retain their prior behavior.

Legacy jobs without retry context cannot use this endpoint. An interruption
before initial preparation/context persistence may require a deliberate new
operation. A saved output whose progress update was interrupted can still
appear failed; the user must review it before authorizing another request.
There is no claim of provider idempotency or global spend reservation.
Frontend retry confirmation and reconnect UX are Phase 02E; integration and
deployment remain gated. Tests use mock providers and disposable PostgreSQL.
