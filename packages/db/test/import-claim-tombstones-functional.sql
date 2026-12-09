-- Run after 202612091800 in the disposable migration database.
begin;
-- Check the deferred claim-artifact trigger at each statement.
set constraints all immediate;

do $$
declare
  household uuid := 'c0000000-0000-0000-0000-000000000001';
  member uuid := 'c0000000-0000-0000-0000-000000000002';
  account uuid := 'c0000000-0000-0000-0000-000000000003';
  card uuid := 'c0000000-0000-0000-0000-000000000004';
  batch uuid := 'c0000000-0000-0000-0000-000000000005';
  imported_tx uuid := 'c0000000-0000-0000-0000-000000000006';
  imported_group uuid := 'c0000000-0000-0000-0000-000000000007';
  tx_claim uuid := 'c0000000-0000-0000-0000-000000000008';
  group_claim uuid := 'c0000000-0000-0000-0000-000000000009';
  tx_fingerprint text := repeat('c', 64);
  group_fingerprint text := repeat('d', 64);
  survivor import_item_claims;
begin
  insert into households (id, name) values (household, 'Claim tombstones');
  insert into allowed_emails (email, household_id)
    values ('claim-tombstones@example.test', household);
  insert into auth.users (id, email, email_confirmed_at)
    values (member, 'claim-tombstones@example.test', now());
  perform set_config('request.jwt.claim.sub', member::text, true);
  insert into accounts (id, household_id, kind, name)
    values (account, household, 'checking', 'Account');
  insert into credit_cards (id, household_id, name)
    values (card, household, 'Card');
  insert into import_batches (id, household_id, source, created_by_user_id)
    values (batch, household, 'nubank_ofx', member);

  insert into transactions
    (id, household_id, kind, amount_cents, occurred_on, description,
     account_id, created_by_user_id)
    values (imported_tx, household, 'expense', 600, '2026-12-01',
            'Imported purchase', account, member);
  insert into import_item_claims
    (id, household_id, source, fingerprint_version, base_fingerprint,
     occurrence_no, artifact_kind, import_batch_id, transaction_id)
    values (tx_claim, household, 'nubank_ofx', 1, tx_fingerprint, 1,
            'transaction', batch, imported_tx);
  insert into import_rows
    (household_id, import_batch_id, transaction_id, claim_id)
    values (household, batch, imported_tx, tx_claim);

  insert into installment_groups
    (id, household_id, credit_card_id, description, total_amount_cents,
     installment_count, purchased_on, created_by_user_id)
    values (imported_group, household, card, 'Imported parcelado', 400, 2,
            '2026-12-01', member);
  insert into import_item_claims
    (id, household_id, source, fingerprint_version, base_fingerprint,
     occurrence_no, artifact_kind, import_batch_id, installment_group_id)
    values (group_claim, household, 'nubank_ofx', 1, group_fingerprint, 1,
            'installment_group', batch, imported_group);
  insert into import_rows
    (household_id, import_batch_id, installment_group_id, claim_id)
    values (household, batch, imported_group, group_claim);

  -- The production bug: this delete violated import_item_claims_transaction_id_fkey.
  delete from transactions where id = imported_tx;
  select * into survivor from import_item_claims where id = tx_claim;
  if survivor.id is null or survivor.transaction_id is not null
     or survivor.household_id is distinct from household
     or survivor.base_fingerprint is distinct from tx_fingerprint
     or survivor.occurrence_no is distinct from 1 then
    raise exception 'deleted transaction did not leave its claim as a tombstone';
  end if;
  if not exists (select 1 from import_rows
                 where claim_id = tx_claim and transaction_id is null) then
    raise exception 'import row lost its claim or kept the deleted transaction';
  end if;

  delete from installment_groups where id = imported_group;
  select * into survivor from import_item_claims where id = group_claim;
  if survivor.id is null or survivor.installment_group_id is not null
     or survivor.household_id is distinct from household
     or survivor.base_fingerprint is distinct from group_fingerprint then
    raise exception 'deleted installment group did not leave its claim as a tombstone';
  end if;
  if not exists (select 1 from import_rows
                 where claim_id = group_claim and installment_group_id is null) then
    raise exception 'import row lost its claim or kept the deleted group';
  end if;

  -- The tombstone still blocks a second natural claim for the same line.
  begin
    insert into import_item_claims
      (household_id, source, fingerprint_version, base_fingerprint,
       occurrence_no, artifact_kind, import_batch_id)
      values (household, 'nubank_ofx', 1, tx_fingerprint, 1, 'transaction', batch);
    raise exception 'tombstoned identity was claimed again';
  exception when unique_violation then null;
  end;

  -- A new claim still needs its declared artifact.
  begin
    insert into import_item_claims
      (household_id, source, fingerprint_version, base_fingerprint,
       occurrence_no, artifact_kind, import_batch_id)
      values (household, 'nubank_ofx', 1, repeat('e', 64), 1, 'transaction', batch);
    raise exception 'claim without an artifact was accepted';
  exception when sqlstate '23514' then null;
  end;

  -- A tombstone cannot be repointed at the other artifact kind.
  insert into installment_groups
    (id, household_id, credit_card_id, description, total_amount_cents,
     installment_count, purchased_on, created_by_user_id)
    values (imported_group, household, card, 'Another parcelado', 400, 2,
            '2026-12-01', member);
  begin
    update import_item_claims set installment_group_id = imported_group
      where id = tx_claim;
    raise exception 'transaction claim accepted an installment group';
  exception when sqlstate '23514' then null;
  end;
end $$;

rollback;
