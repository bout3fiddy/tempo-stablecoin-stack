-- Hash only the committed identity, terms and receipt. Do not read session or signed bytes.
SELECT encode(sha256(convert_to(jsonb_build_array(
  c.id,c.public_key,c.rp_id,c.wallet,o.id,o.kind,o.reference,o.units,o.chain_id,o.controller,
  o.token,o.state,b.id,b.kind,b.cents,b.posted_at AT TIME ZONE 'UTC',cash.delta_cents,
  d.tx_hash,d.log_index,d.block_hash,d.block_number,d.units,d.actual_credited_address
)::text,'UTF8')),'hex')
FROM ledger.operations o
JOIN ledger.credentials c ON c.wallet=o.owner
JOIN ledger.bank_movements b ON b.operation_id=o.id
JOIN ledger.cash_movements cash ON cash.bank_id=b.id
JOIN ledger.delivery_receipts d ON d.operation_id=o.id
WHERE o.id=:'operation_id'::uuid AND o.kind='deposit' AND o.state='finalized'
  AND d.disposition='delivered' AND d.units=o.units AND cash.delta_cents=b.cents;
