-- Canonical private bank statement: one ASCII line per receipt, ordered by UUID; hash the stream.
-- Never export the dump/outbox or use SUM alone to certify that distinct postings agree.
SELECT b.id::text || '|' || b.operation_id::text || '|' || b.kind || '|' || b.cents::text ||
  '|' || b.alias || '|' || coalesce(c.delta_cents::text,'missing')
FROM ledger.bank_movements b LEFT JOIN ledger.cash_movements c ON c.bank_id=b.id ORDER BY b.id;
