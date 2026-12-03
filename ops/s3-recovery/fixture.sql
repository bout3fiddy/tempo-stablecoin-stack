-- Synthetic oracle: one 37-cent finalized deposit, one CLOSED attempt, one delivery.
-- No key, valid signed envelope, RPC, bank provider, wallet or worker is involved.
INSERT INTO credentials VALUES ('fixture','0x'||repeat('7',128),'fixture.invalid',
  '0x'||repeat('1',40),0);
INSERT INTO operations (id,owner,kind,request_key,chain_id,controller,token,reference,units,cents,
  alias,recipient,state,created_at,reviewed_route)
SELECT '00000000-0000-4000-8000-000000000001',w,'deposit','fixture-cut',42431,
  '0x'||repeat('2',40),'0x'||repeat('3',40),'0x'||repeat('4',64),370000,37,'fake:checking',w,
  'finalized',now(),jsonb_build_object('requestedAddress',w,'resolvedReceiver',w,
  'expectedDisposition','delivered','blockHash','0x'||repeat('5',64))
FROM (SELECT wallet AS w FROM credentials WHERE id='fixture') a;
INSERT INTO bank_movements (id,operation_id,kind,cents,alias)
SELECT '00000000-0000-4000-8000-000000000002',id,kind,cents,alias FROM operations;
INSERT INTO finalized_events
  (chain_id,emitter,tx_hash,log_index,block_number,block_hash,event_type,fields,operation_id)
SELECT chain_id,token,'0x'||repeat('6',64),0,1,'0x'||repeat('5',64),'mint','{}',id
FROM operations;
INSERT INTO funded_obligations SELECT b.operation_id,b.id,e.id
FROM bank_movements b JOIN finalized_events e USING(operation_id);
INSERT INTO mint_jobs(operation_id,state) SELECT id,'done' FROM operations;
INSERT INTO finalized_deliveries(operation_id,event_id,disposition,requested_address,
  resolved_receiver,actual_credited_address,units)
SELECT o.id,e.id,'delivered',o.owner,o.owner,o.owner,o.units FROM operations o
JOIN finalized_events e ON e.operation_id=o.id;
INSERT INTO signed_attempts(id,operation_id,chain_id,sender,nonce_key,nonce,signed_bytes,
  network_hash,expires_at,state,closed_at)
SELECT '00000000-0000-4000-8000-000000000003',id,chain_id,controller,0,1,decode('00','hex'),
  '0x'||repeat('6',64),now(),'finalized',now() FROM operations;
INSERT INTO scan_cursors SELECT chain_id,emitter,'settlement',block_number,block_hash
FROM finalized_events;
