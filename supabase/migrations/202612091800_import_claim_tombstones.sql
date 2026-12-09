-- Deleting an imported transaction or installment group keeps its import claim
-- and only clears the link. The claim is the importer's memory that a statement
-- line was already imported, so a deliberately deleted row stays deleted on
-- re-import; the explicit override path brings it back on purpose.
alter table import_item_claims
  drop constraint if exists import_item_claims_transaction_id_fkey,
  drop constraint if exists import_item_claims_hh_transaction_fk,
  drop constraint if exists import_item_claims_installment_group_id_fkey,
  drop constraint if exists import_item_claims_hh_group_fk,
  add constraint import_item_claims_transaction_id_fkey
    foreign key (transaction_id)
    references transactions (id) on delete set null,
  add constraint import_item_claims_hh_transaction_fk
    foreign key (household_id, transaction_id)
    references transactions (household_id, id) on delete set null (transaction_id),
  add constraint import_item_claims_installment_group_id_fkey
    foreign key (installment_group_id)
    references installment_groups (id) on delete set null,
  add constraint import_item_claims_hh_group_fk
    foreign key (household_id, installment_group_id)
    references installment_groups (household_id, id) on delete set null (installment_group_id);

create or replace function validate_import_item_claim_artifact()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  current_claim import_item_claims;
  -- A new claim must end its transaction holding its declared artifact. A later
  -- update may clear it (the artifact was deleted), never swap in the other kind.
  artifact_required boolean := tg_op = 'INSERT';
begin
  -- A deferred INSERT event retains its original NEW tuple, so read the final
  -- row state after all artifact/link updates in the transaction.
  select * into current_claim from import_item_claims where id = new.id;
  if (current_claim.artifact_kind = 'transaction'
      and (current_claim.installment_group_id is not null
        or (artifact_required and current_claim.transaction_id is null)))
     or (current_claim.artifact_kind = 'installment_group'
      and (current_claim.transaction_id is not null
        or (artifact_required and current_claim.installment_group_id is null))) then
    raise exception 'import item claim % does not have exactly its declared artifact', new.id
      using errcode = '23514';
  end if;
  return null;
end;
$$;
