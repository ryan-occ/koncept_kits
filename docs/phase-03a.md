# Phase 03A — AI usage accounting

The new attempt ledger records an intent before dispatching each live SDK request, including web-search fallback as a separate request. Successful, rejected, failed-response and uncertain attempts are tracked. Missing token counts are null in the ledger; legacy success counters remain separate and are not summed into the new ledger. A pending record after a process interruption or failed settlement represents possible expenditure, not confirmed spend.

The daily UTC aggregate at GET /api/usage/accounting reports recorded attempts only. It does not reconstruct historical activity or reconcile provider invoices. No price schedule is configured; actual or estimated monetary figures are null and every live attempt is treated as having unknown charges. Mock activity does not invoke OpenAI. Rule-based research/specification paths that never call a provider do not produce attempts. Memory storage is volatile; persistent accounting requires PostgreSQL.

No prompt, image payload, provider key or raw provider error is stored in attempt snapshots. The ledger records model, operation, endpoint, timing, outcome and reported usage. Reported web-search tool calls are counted from response output, not independently verified billing events. The ledger is not a reservation or global spending cap; those controls belong to subsequent phases. Existing successful-image counters and limits are preserved.

Tests stub the SDK and use synthetic fixtures and the dedicated local PostgreSQL test database only. No live provider calls or production migrations are part of verification.
