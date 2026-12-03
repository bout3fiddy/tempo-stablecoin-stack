-- Runtime is not a schema owner. Only the bank trigger may post directly to cash accounts.
ALTER FUNCTION ledger.post_cash() SECURITY DEFINER SET search_path = pg_catalog, ledger, pg_temp;
REVOKE ALL ON FUNCTION ledger.post_cash() FROM PUBLIC;
-- PostgreSQL REVOKE ALL on tables also removes their column grants. Reset direct ACLs on
-- existing objects, including archives, rather than layering new grants over stale writer access.
REVOKE ALL ON ALL TABLES IN SCHEMA ledger FROM service;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA ledger FROM service;
GRANT USAGE ON SEQUENCE review_revision, login_order TO service;
GRANT SELECT ON schema_migrations, credentials, login_challenges, wallet_sessions, admin_sessions,
  admin_login_limit, operations, finalized_events, scan_cursors, bank_movements, cash_movements,
  cash_position, funded_obligations, mint_jobs, signed_attempts, burn_payables, unpaid_burns,
  finalized_deliveries, delivery_receipts, issuer_health, issuance_attempts, token_activity,
  wallet_blocks, scan_partial, scan_exceptions, sponsored_reviews, sponsored_attempts,
  wallet_budget, sponsor_budget, handoff_limit, payout_retries, incompatible_funding,
  settlement_gaps, retirement_pages, retirement_conflicts, absent_attempts, verified_legacy_events,
  needs_legacy_projection, unverified_legacy_events, retirement_effects, issuer_absences,
  payment_links, operation_links, link_deliveries
  TO service;
-- Payment link terms, checkout bindings and delivery outcomes are append-only evidence.
GRANT INSERT ON payment_links, operation_links, link_deliveries TO service;
GRANT INSERT ON credentials, operations, bank_movements, funded_obligations, mint_jobs,
  signed_attempts, finalized_events, scan_cursors, burn_payables, finalized_deliveries TO service;
GRANT INSERT, DELETE ON wallet_sessions, admin_sessions TO service;
-- Both challenge issuance and activation take their order from the same sequence default.
GRANT INSERT(challenge,expires_at), DELETE ON login_challenges TO service;
GRANT SELECT ON wallet_login_keys TO service;
GRANT SELECT, INSERT, DELETE ON recovery_enrollment_tickets TO service;
GRANT SELECT, INSERT, UPDATE(counter) ON recovery_signers TO service;
GRANT SELECT, INSERT ON recovery_submissions TO service;
-- A packet proven unable to land releases its own reservation: the lapse proof is append-only,
-- and the delete triggers refuse any signer or submission row without one.
GRANT SELECT, INSERT ON recovery_lapses TO service;
GRANT DELETE ON recovery_signers, recovery_submissions TO service;
GRANT SELECT, INSERT(id,operation_id,transaction_hash,block_hash,block_number,config_commitment,
  activated_at,expires_at,token,cap_units) ON recovery_activations TO service;
-- The identity consumer appends verified cutovers. Their order comes only from login_order.
GRANT SELECT, INSERT(id,operation_id,transaction_hash,block_hash,block_number,config_commitment,
  replacement_valid_before) ON recovery_promotions TO service;
GRANT INSERT, UPDATE(window_start,attempts) ON admin_login_limit TO service;
GRANT UPDATE(counter) ON credentials TO service;
GRANT UPDATE(state) ON operations TO service;
GRANT UPDATE(minted_event_id) ON funded_obligations TO service;
GRANT UPDATE(state,lease_owner,lease_until,next_run_at,failures) ON mint_jobs TO service;
GRANT UPDATE(state,closed_at,lease_owner,lease_until,next_run_at,failures) ON signed_attempts
  TO service;
GRANT UPDATE(operation_id) ON finalized_events TO service;
GRANT UPDATE(block_number,block_hash) ON scan_cursors TO service;
-- settle uses ON CONFLICT DO UPDATE operation_id=excluded.operation_id on the same payable.
GRANT UPDATE(receipt_id,operation_id) ON burn_payables TO service;
GRANT INSERT ON issuance_attempts, token_activity, wallet_blocks, incompatible_funding,
  sponsored_reviews, sponsored_attempts, wallet_budget, sponsor_budget, payout_retries,
  handoff_limit, verified_legacy_events, retirement_effects, absent_attempts,
  retirement_conflicts, issuer_absences TO service;
GRANT INSERT, DELETE ON scan_partial, settlement_gaps, retirement_pages TO service;
GRANT DELETE ON scan_cursors, scan_exceptions TO service;
GRANT UPDATE(native_transfer) ON token_activity TO service;
GRANT UPDATE(units,block_number,block_hash) ON wallet_blocks TO service;
GRANT UPDATE(next_tx,next_log,large) ON scan_partial TO service;
GRANT UPDATE(block_hash) ON settlement_gaps TO service;
GRANT UPDATE(reserved,spent) ON wallet_budget TO service;
GRANT UPDATE(reserved,settled_block) ON sponsor_budget TO service;
GRANT UPDATE(requests,since) ON handoff_limit TO service;
GRANT UPDATE(failures,due,stalled) ON payout_retries TO service;
GRANT UPDATE(next_block,parent_hash) ON retirement_pages TO service;
GRANT UPDATE(event_id) ON retirement_effects TO service;
-- Public demo top-ups: expired unconfirmed proposals are the only rows the service deletes
-- (server/admin/demo-journal.ts); a trigger retains confirmed history (012-recovery-paths).
GRANT SELECT, INSERT, DELETE ON demo_top_ups TO service;
GRANT UPDATE(state,confirmed_at,claimed_at,reference,notice) ON demo_top_ups TO service;

-- Match reportDatabase's projection selection. A missing view must abort the upgrade,
-- not silently fall back to the unverified legacy event shape.
DO $$ DECLARE ns text := 'report_' || md5(current_schema()); BEGIN
  IF (SELECT needed FROM needs_legacy_projection) THEN
    EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA %I FROM service', ns);
    EXECUTE format('REVOKE ALL ON SCHEMA %I FROM service', ns);
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO service', ns);
    EXECUTE format('GRANT SELECT ON %I.finalized_events, %I.funded_obligations TO service',ns,ns);
  END IF;
END $$;
