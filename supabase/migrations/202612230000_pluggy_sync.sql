-- One card per connection. The server resolves its account before applying any entries.
create table if not exists pluggy_connections (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references households(id) on delete cascade,
  owner_user_id uuid not null references auth.users(id),
  item_id text not null unique check (btrim(item_id) <> ''),
  bank_name text not null,
  bank_updated_at timestamptz,
  consent_expires_at timestamptz,
  activated_at timestamptz,
  last_synced_at timestamptz,
  last_error text,
  sync_run_id uuid,
  sync_started_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (household_id, id),
  check ((sync_run_id is null) = (sync_started_at is null))
);

create table if not exists pluggy_accounts (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null,
  connection_id uuid not null unique,
  pluggy_account_id text not null unique check (btrim(pluggy_account_id) <> ''),
  credit_card_id uuid unique,
  account_id uuid unique,
  start_bill_month text not null check (start_bill_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  check (num_nonnulls(credit_card_id, account_id) = 1),
  unique (household_id, pluggy_account_id),
  foreign key (household_id, connection_id) references pluggy_connections(household_id, id) on delete cascade,
  foreign key (household_id, credit_card_id) references credit_cards(household_id, id) on delete restrict,
  foreign key (household_id, account_id) references accounts(household_id, id) on delete restrict
);

create table if not exists pluggy_records (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null,
  pluggy_account_id text not null,
  pluggy_transaction_id text not null unique check (btrim(pluggy_transaction_id) <> ''),
  pluggy_bill_id text,
  status text not null check (status in ('PENDING','POSTED')),
  kind transaction_kind not null check (kind in ('expense','income')),
  amount_cents bigint not null check (amount_cents > 0),
  occurred_on date not null,
  bill_month text not null check (bill_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  installment_number integer,
  installment_count integer,
  purchased_on date,
  last_seen_at timestamptz not null default now(),
  missing_since timestamptz,
  plan_key text,
  description_key text not null,
  state text not null check (state in ('linked','conflict','dismissed')),
  transaction_id uuid unique references transactions(id) on delete set null,
  installment_id uuid unique references installments(id) on delete set null,
  applied_amount_cents bigint,
  applied_occurred_on date,
  applied_fingerprint text,
  verified_at timestamptz,
  verified_by text check (verified_by in ('user','ofx','link')),
  held_description text,
  foreign key (household_id, pluggy_account_id)
    references pluggy_accounts(household_id, pluggy_account_id) on delete cascade,
  check (num_nonnulls(plan_key, installment_number, installment_count, purchased_on) in (0,4)),
  check (installment_count > 1 and installment_number between 1 and installment_count),
  check (transaction_id is null or (state = 'linked' and plan_key is null)),
  check (installment_id is null or (state = 'linked' and plan_key is not null)),
  check ((verified_at is null) = (verified_by is null)),
  check ((state = 'conflict') = (held_description is not null))
);
create index if not exists pluggy_records_account_idx on pluggy_records(pluggy_account_id, plan_key);

-- 0005 grants DML on future tables by default.
do $$
declare
  tab text;
  api_role text;
begin
  foreach tab in array array['pluggy_connections','pluggy_accounts','pluggy_records'] loop
    execute format('alter table %I enable row level security', tab);
    execute format('drop policy if exists pluggy_member_read on %I', tab);
    execute format('create policy pluggy_member_read on %I for select using (is_household_member(household_id))', tab);
    execute format('revoke all on %I from public', tab);
    foreach api_role in array array['anon','authenticated','service_role'] loop
      begin
        execute format('revoke all on %I from %I', tab, api_role);
        if api_role <> 'anon' then
          execute format('grant select on %I to %I', tab, api_role);
        end if;
      exception when undefined_object then null; end;
    end loop;
  end loop;
end $$;

alter table transactions add column if not exists bank_invoice_month text
  check (bank_invoice_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$');

create or replace function set_transaction_invoice_month()
returns trigger language plpgsql set search_path = public, pg_temp
as $$
declare
  candidate_month date;
  bumps integer := 0;
begin
  if new.credit_card_id is null or new.kind = 'transfer'
     or (tg_op = 'UPDATE' and old.credit_card_id is distinct from new.credit_card_id) then
    new.bank_invoice_month := null;
  end if;
  if new.bank_invoice_month is not null then
    new.invoice_month := new.bank_invoice_month;
    return new;
  end if;

  if tg_op = 'UPDATE' and old.bank_invoice_month is null
     and new.occurred_on is not distinct from old.occurred_on
     and new.credit_card_id is not distinct from old.credit_card_id
     and new.kind is not distinct from old.kind then
    new.invoice_month := old.invoice_month;
    return new;
  end if;

  new.invoice_month := null;
  if new.credit_card_id is not null and new.kind <> 'transfer' then
    candidate_month := date_trunc('month', new.occurred_on)::date;
    if new.import_batch_id is null then
      while card_bill_is_closed(new.credit_card_id, to_char(candidate_month, 'YYYY-MM')) loop
        if bumps >= 24 then
          raise exception 'invoice_month: no open fatura after 24 month advances'
            using errcode = '22023';
        end if;
        candidate_month := (candidate_month + interval '1 month')::date;
        bumps := bumps + 1;
      end loop;
    end if;
    new.invoice_month := to_char(candidate_month, 'YYYY-MM');
  end if;
  return new;
end $$;
drop trigger if exists transactions_set_invoice_month on transactions;
create trigger transactions_set_invoice_month
  before insert or update of occurred_on, credit_card_id, kind, invoice_month, bank_invoice_month on transactions
  for each row execute function set_transaction_invoice_month();

-- Helpers run as their caller. Only the six RPCs below get API execute grants.
create or replace function _pluggy_require_member(h uuid) returns void
language plpgsql set search_path = public, pg_temp as $$
begin
  -- The current version of 0019 (202610080003) requires a member even for the bot.
  if h is null or auth.uid() is null or not is_household_member(h) then
    raise exception 'Not a member of household' using errcode = '42501';
  end if;
end $$;

create or replace function pluggy_connect(target_household_id uuid, target_item_id text,
  target_bank_name text, target_pluggy_account_id text, target_credit_card_id uuid,
  target_start_bill_month text) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  conn uuid;
begin
  perform _pluggy_require_member(target_household_id);
  insert into pluggy_connections(household_id, owner_user_id, item_id, bank_name)
  values (target_household_id, auth.uid(), target_item_id, target_bank_name)
  on conflict (item_id) do nothing returning id into conn;
  if conn is null then
    select c.id into conn from pluggy_connections c join pluggy_accounts a on a.connection_id = c.id
    where c.item_id = target_item_id and c.household_id = target_household_id
      and a.pluggy_account_id = target_pluggy_account_id and a.credit_card_id = target_credit_card_id;
    if conn is null then
      raise exception 'Connection already in use' using errcode = '23505';
    end if;
  else
    insert into pluggy_accounts(household_id, connection_id, pluggy_account_id, credit_card_id, start_bill_month)
    values (target_household_id, conn, target_pluggy_account_id, target_credit_card_id, target_start_bill_month);
  end if;
  return conn;
exception when others then
  raise exception 'Pluggy connection failed' using errcode = sqlstate;
end $$;

create or replace function pluggy_begin_sync(target_connection_id uuid) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  run uuid;
begin
  perform _pluggy_require_member((select household_id from pluggy_connections where id = target_connection_id));
  update pluggy_connections set sync_run_id = gen_random_uuid(), sync_started_at = now(), updated_at = now()
    where id = target_connection_id and (sync_run_id is null or sync_started_at < now() - interval '10 minutes')
    returning sync_run_id into run;
  return run;
end $$;

-- Hold the connection lock through the whole apply/fail, including the run check.
create or replace function _pluggy_lock_run(conn uuid, run uuid) returns void
language plpgsql set search_path = public, pg_temp as $$
declare
  c pluggy_connections;
begin
  select * into c from pluggy_connections where id = conn for update;
  perform _pluggy_require_member(c.household_id);
  if run is null or run is distinct from c.sync_run_id then
    raise exception 'Stale sync run' using errcode = '22023';
  end if;
end $$;

create or replace function pluggy_fail_sync(target_connection_id uuid, target_run_id uuid, error_code text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform _pluggy_lock_run(target_connection_id, target_run_id);
  update pluggy_connections set sync_run_id = null, sync_started_at = null,
    last_error = error_code, updated_at = now() where id = target_connection_id;
end $$;

create or replace function pluggy_verify_records(target_household_id uuid, record_ids uuid[], source text)
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare
  changed integer;
begin
  perform _pluggy_require_member(target_household_id);
  if source is null or source not in ('user','ofx') or exists (
    select from unnest(record_ids) rid where not exists (
      select from pluggy_records where id = rid and household_id = target_household_id
    )
  ) then
    raise exception 'Invalid verification' using errcode = '22023';
  end if;
  update pluggy_records set verified_at = now(), verified_by = source
    where household_id = target_household_id and id = any(record_ids)
      and state = 'linked' and verified_at is null;
  get diagnostics changed = row_count;
  return changed;
end $$;

create or replace function pluggy_delete_plan(target_household_id uuid, target_group_id uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform _pluggy_require_member(target_household_id);
  perform 1 from installment_groups where household_id = target_household_id and id = target_group_id for update;
  -- Only sync-created groups have a purchase date written by sync. Links never do.
  if not found or not exists (
    select from installments i join pluggy_records r on r.installment_id = i.id
    where i.installment_group_id = target_group_id and r.household_id = target_household_id
      and r.applied_occurred_on is not null
  ) or exists (
    select from installments where installment_group_id = target_group_id
      and household_id <> target_household_id
  ) then
    raise exception 'Not a sync-created plan' using errcode = '22023';
  end if;
  update pluggy_records set state = 'dismissed', installment_id = null
    where household_id = target_household_id and installment_id in (
      select id from installments where installment_group_id = target_group_id
    );
  delete from installment_groups where id = target_group_id and household_id = target_household_id;
end $$;

-- Keep bank facts separate from the values actually applied to the app.
create or replace function _pluggy_facts(r pluggy_records, e jsonb) returns pluggy_records
language plpgsql set search_path = public, pg_temp as $$
begin
  if jsonb_typeof(e->'amountCents') is distinct from 'number'
     or jsonb_typeof(e->'description') is distinct from 'string'
     or jsonb_typeof(e->'pluggyTransactionId') is distinct from 'string'
     or jsonb_typeof(e->'descriptionKey') is distinct from 'string'
     or not (e ?& array['installment','pluggyBillId','status','kind','occurredOn','billMonth'])
     or jsonb_typeof(e->'pluggyBillId') not in ('null','string')
     or e->>'occurredOn' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     or (e->'installment' <> 'null'::jsonb and (
       jsonb_typeof(e#>'{installment,planKey}') is distinct from 'string'
       or jsonb_typeof(e#>'{installment,number}') is distinct from 'number'
       or jsonb_typeof(e#>'{installment,count}') is distinct from 'number'
       or e#>>'{installment,purchasedOn}' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
     )) then
    raise exception 'Invalid bank entry' using errcode = '22023';
  end if;
  r.pluggy_transaction_id := e->>'pluggyTransactionId';
  r.pluggy_bill_id := e->>'pluggyBillId';
  r.kind := e->>'kind';
  r.status := e->>'status';
  r.amount_cents := e->>'amountCents';
  r.occurred_on := e->>'occurredOn';
  r.bill_month := e->>'billMonth';
  r.description_key := e->>'descriptionKey';
  -- The plan is part of the record's identity. The bank can later drop or
  -- change installment data without moving a parcel that is already saved.
  if r.id is null then
    r.plan_key := e#>>'{installment,planKey}';
    r.installment_number := e#>>'{installment,number}';
    r.installment_count := e#>>'{installment,count}';
    r.purchased_on := e#>>'{installment,purchasedOn}';
  end if;
  r.missing_since := null;
  r.held_description := case when r.state = 'conflict' then e->>'description' end;
  return r;
end $$;

create or replace function _pluggy_save(r pluggy_records) returns void
language plpgsql set search_path = public, pg_temp as $$
begin
  r.last_seen_at := now();
  if r.id is null then
    r.id := gen_random_uuid();
    insert into pluggy_records select r.*;
  else
    update pluggy_records set
      pluggy_transaction_id = r.pluggy_transaction_id, pluggy_bill_id = r.pluggy_bill_id,
      kind = r.kind, status = r.status, amount_cents = r.amount_cents, occurred_on = r.occurred_on,
      bill_month = r.bill_month, description_key = r.description_key, plan_key = r.plan_key,
      installment_number = r.installment_number, installment_count = r.installment_count,
      purchased_on = r.purchased_on, last_seen_at = r.last_seen_at, missing_since = r.missing_since,
      state = r.state, held_description = r.held_description, transaction_id = r.transaction_id,
      installment_id = r.installment_id, applied_amount_cents = r.applied_amount_cents,
      applied_occurred_on = r.applied_occurred_on, applied_fingerprint = r.applied_fingerprint,
      verified_by = r.verified_by, verified_at = r.verified_at
    where id = r.id and pluggy_account_id = r.pluggy_account_id;
  end if;
end $$;

-- Use core SHA-256 so the extension schema does not affect the definer search path.
create or replace function _pluggy_fingerprint(t transactions) returns text
language sql stable set search_path = public, pg_temp as $$
  select encode(sha256(convert_to(jsonb_build_array(t.amount_cents, t.occurred_on, t.description,
    t.category_id, t.subcategory_id, t.responsibility_scope, t.responsible_user_id,
    t.kind, t.credit_card_id)::text, 'UTF8')), 'hex')
$$;

create or replace function _pluggy_fingerprint(i installments, g installment_groups) returns text
language sql stable set search_path = public, pg_temp as $$
  select encode(sha256(convert_to(jsonb_build_array(i.amount_cents, i.due_month, i.description,
    i.category_id, i.subcategory_id, i.responsibility_scope, i.responsible_user_id,
    g.id, g.purchased_on, g.description, g.purchase_description, g.category_id, g.subcategory_id,
    g.responsibility_scope, g.responsible_user_id)::text, 'UTF8')), 'hex')
$$;

-- A purchase that left the bank keeps its entry when the user edited or
-- confirmed it. Linking its replacement drops the old record, and returns the
-- date that marks the entry as created by a sync.
create or replace function _pluggy_release(a pluggy_accounts, old_transaction_id uuid, old_installment_id uuid)
returns date language sql set search_path = public, pg_temp as $$
  delete from pluggy_records where pluggy_account_id = a.pluggy_account_id and missing_since is not null
    and (transaction_id = old_transaction_id or installment_id = old_installment_id)
  returning applied_occurred_on
$$;

-- Same estimate as planTotal in reconcile.ts: parcels before the first known
-- one count as the average, and later gaps stay out until the bank sends them.
create or replace function _pluggy_group_total(target_group_id uuid) returns void
language sql set search_path = public, pg_temp as $$
  update installment_groups set updated_at = now(), total_amount_cents = (
    select sum(amount_cents) + (min(number) - 1) * round(sum(amount_cents)::numeric / count(*))
    from installments where installment_group_id = target_group_id
  ) where id = target_group_id
$$;

create or replace function _pluggy_transaction(a pluggy_accounts, r pluggy_records, op jsonb)
returns pluggy_records language plpgsql set search_path = public, pg_temp as $$
declare
  t transactions;
begin
  if r.plan_key is not null then
    raise exception 'Expected single purchase' using errcode = '22023';
  end if;
  if op->>'type' = 'create_transaction' then
    insert into transactions(household_id, credit_card_id, kind, amount_cents, occurred_on, description,
      bank_invoice_month, category_id, subcategory_id, created_by_user_id)
    values (a.household_id, a.credit_card_id, r.kind, r.amount_cents, r.occurred_on,
      op#>>'{entry,description}', r.bill_month, (op#>>'{category,categoryId}')::uuid,
      (op#>>'{category,subcategoryId}')::uuid, auth.uid()) returning * into t;
    r.applied_occurred_on := t.occurred_on;
  else
    update transactions set bank_invoice_month = r.bill_month, updated_at = now()
    where id = (op->>'transactionId')::uuid and household_id = a.household_id
      and credit_card_id = a.credit_card_id and kind = r.kind
      -- The entry may have been edited since it was matched.
      and abs(amount_cents - r.amount_cents) <= 10 and abs(occurred_on - r.occurred_on) <= 5
    returning * into t;
    if not found then
      raise exception 'Invalid transaction link' using errcode = '22023';
    end if;
    r.applied_occurred_on := _pluggy_release(a,t.id,null);
  end if;
  r.transaction_id := t.id;
  if t.amount_cents = r.amount_cents then r.applied_amount_cents := t.amount_cents; end if;
  r.applied_fingerprint := _pluggy_fingerprint(t);
  return r;
end $$;

create or replace function _pluggy_new_group(a pluggy_accounts, r pluggy_records, op jsonb)
returns installment_groups language plpgsql set search_path = public, pg_temp as $$
declare
  t transactions;
  g installment_groups;
begin
  if op->>'type' = 'convert_transaction' then
    select * into t from transactions where id = (op->>'transactionId')::uuid
      and household_id = a.household_id and credit_card_id = a.credit_card_id and kind = 'expense'
      and amount_cents = (op->>'totalAmountCents')::bigint for update;
    if t.id is not null then perform _pluggy_release(a,t.id,null); end if;
    if t.id is null or exists(select from pluggy_records where transaction_id = t.id) then
      raise exception 'Invalid conversion' using errcode = '22023';
    end if;
  else
    t.description := op#>>'{entries,0,description}';
    t.category_id := op#>>'{category,categoryId}';
    t.subcategory_id := op#>>'{category,subcategoryId}';
    t.responsibility_scope := 'household';
  end if;
  insert into installment_groups(household_id, credit_card_id, description, total_amount_cents,
    installment_count, purchased_on, category_id, subcategory_id, responsibility_scope,
    responsible_user_id, created_by_user_id)
  values (a.household_id, a.credit_card_id, t.description, (op->>'totalAmountCents')::bigint,
    r.installment_count, r.purchased_on, t.category_id, t.subcategory_id, t.responsibility_scope,
    t.responsible_user_id, auth.uid()) returning * into g;
  return g;
end $$;

create or replace function _pluggy_parcel(a pluggy_accounts, r pluggy_records, op jsonb, g installment_groups)
returns pluggy_records language plpgsql set search_path = public, pg_temp as $$
declare
  i installments;
  action text := op->>'type';
begin
  if r.plan_key is null or r.kind <> 'expense' then
    raise exception 'Expected installment' using errcode = '22023';
  end if;
  if action = 'link_parcel' then
    update installments set due_month = r.bill_month, updated_at = now()
      where id = (op->>'installmentId')::uuid and household_id = a.household_id
        and credit_card_id = a.credit_card_id and number = r.installment_number
        and installment_count = r.installment_count
      returning * into i;
    select * into g from installment_groups where id = i.installment_group_id
      and household_id = a.household_id and credit_card_id = a.credit_card_id;
    if not found then
      raise exception 'Invalid parcel link' using errcode = '22023';
    end if;
    r.applied_occurred_on := _pluggy_release(a,null,i.id);
  else
    if action = 'add_parcel' then
      select * into g from installment_groups where id = (op->>'groupId')::uuid
        and household_id = a.household_id and credit_card_id = a.credit_card_id for update;
    end if;
    if g.id is null or g.installment_count is distinct from r.installment_count then
      raise exception 'Invalid installment group' using errcode = '22023';
    end if;
    insert into installments(household_id, credit_card_id, installment_group_id, number,
      installment_count, amount_cents, due_month, description, category_id, subcategory_id,
      responsibility_scope, responsible_user_id, created_by_user_id)
    values (a.household_id, a.credit_card_id, g.id, r.installment_number, g.installment_count,
      r.amount_cents, r.bill_month, g.description, g.category_id, g.subcategory_id,
      g.responsibility_scope, g.responsible_user_id, auth.uid()) returning * into i;
    -- A parcel added to a typed plan must not make the plan deletable.
    if action <> 'add_parcel' or exists (
      select from installments peer join pluggy_records rec on rec.installment_id = peer.id
      where peer.installment_group_id = g.id and rec.applied_occurred_on is not null
        and rec.pluggy_account_id = a.pluggy_account_id
    ) then
      r.applied_occurred_on := g.purchased_on;
      if action = 'add_parcel' then perform _pluggy_group_total(g.id); end if;
    end if;
  end if;
  r.installment_id := i.id;
  if i.amount_cents = r.amount_cents then r.applied_amount_cents := i.amount_cents; end if;
  r.applied_fingerprint := _pluggy_fingerprint(i,g);
  return r;
end $$;

-- Resolve a hold in place. Check replay before creating a group or consuming a
-- conversion candidate, which may no longer exist after an earlier apply.
create or replace function _pluggy_ingest(a pluggy_accounts, op jsonb) returns boolean
language plpgsql set search_path = public, pg_temp as $$
declare
  action text := op->>'type';
  entries jsonb := case when action in ('hold','create_plan','convert_transaction')
    then op->'entries' else jsonb_build_array(op->'entry') end;
  e jsonb;
  r pluggy_records;
  g installment_groups;
  wrote boolean := false;
  skipped boolean := false;
begin
  if jsonb_typeof(entries) is distinct from 'array' or jsonb_array_length(entries) = 0
     or (action in ('create_transaction','create_plan') and (
       jsonb_typeof(op->'category') is distinct from 'object'
       or not (op->'category' ?& array['categoryId','subcategoryId'])
     ))
     or (action in ('create_plan','convert_transaction')
       and jsonb_typeof(op->'totalAmountCents') is distinct from 'number') then
    raise exception 'Invalid purchase' using errcode = '22023';
  end if;
  for e in select value from jsonb_array_elements(entries) loop
    select * into r from pluggy_records where pluggy_transaction_id = e->>'pluggyTransactionId' for update;
    if found then
      if r.pluggy_account_id <> a.pluggy_account_id then
        raise exception 'Invalid account' using errcode = '22023';
      end if;
      if r.state <> 'conflict' then
        skipped := true;
        continue;
      end if;
    end if;
    r.household_id := a.household_id;
    r.pluggy_account_id := a.pluggy_account_id;
    r.state := case when action = 'hold' then 'conflict' else 'linked' end;
    r := _pluggy_facts(r,e);
    if action in ('link_transaction','link_parcel','convert_transaction') then
      r.verified_by := 'link';
      r.verified_at := now();
    end if;
    if action in ('create_transaction','link_transaction') then
      r := _pluggy_transaction(a,r,op);
    elsif action <> 'hold' then
      if action in ('create_plan','convert_transaction') then
        if r.plan_key is null or r.plan_key is distinct from entries#>>'{0,installment,planKey}' then
          raise exception 'Invalid plan' using errcode = '22023';
        end if;
        if g.id is null then g := _pluggy_new_group(a,r,op); end if;
      end if;
      r := _pluggy_parcel(a,r,op,g);
    end if;
    perform _pluggy_save(r);
    wrote := true;
  end loop;
  if g.id is not null and skipped then
    raise exception 'Partial plan replay' using errcode = '22023';
  end if;
  if g.id is not null and action = 'convert_transaction' then
    update import_item_claims set artifact_kind = 'installment_group',
      installment_group_id = g.id, transaction_id = null
      where household_id = a.household_id and transaction_id = (op->>'transactionId')::uuid;
    delete from transactions where id = (op->>'transactionId')::uuid and household_id = a.household_id;
  end if;
  return wrote;
end $$;

create or replace function _pluggy_dismiss(a pluggy_accounts, ids jsonb) returns void
language plpgsql set search_path = public, pg_temp as $$
declare
  key text;
begin
  if jsonb_typeof(ids) is distinct from 'array' or jsonb_array_length(ids) = 0 then
    raise exception 'Invalid dismissal' using errcode = '22023';
  end if;
  for key in select jsonb_array_elements_text(ids) loop
    perform 1 from pluggy_records where pluggy_account_id = a.pluggy_account_id and pluggy_transaction_id = key;
    if not found then raise exception 'Unknown conflict' using errcode = '22023'; end if;
    update pluggy_records set state = 'dismissed', held_description = null
      where pluggy_account_id = a.pluggy_account_id and pluggy_transaction_id = key and state = 'conflict';
  end loop;
end $$;

-- Compare under row locks. Only advance the fingerprint if the previous app
-- snapshot still matched, or a later bank update could hide an earlier edit.
create or replace function _pluggy_update(a pluggy_accounts, previous pluggy_records, op jsonb)
returns boolean language plpgsql set search_path = public, pg_temp as $$
declare
  r pluggy_records := _pluggy_facts(previous,op->'entry');
  t transactions;
  i installments;
  g installment_groups;
  pristine boolean;
  recalculate boolean := false;
begin
  if op->>'type' = 'update' and r.pluggy_transaction_id is distinct from previous.pluggy_transaction_id then
    raise exception 'Transaction ID mismatch' using errcode = '22023';
  end if;
  if r is not distinct from previous then return false; end if;
  -- Persist an ID-only replacement without rewriting or counting the entry.
  previous.pluggy_transaction_id := r.pluggy_transaction_id;
  if r is not distinct from previous then
    perform _pluggy_save(r);
    return false;
  end if;
  if r.transaction_id is not null then
    select * into t from transactions where id = r.transaction_id and household_id = a.household_id
      and credit_card_id = a.credit_card_id for update;
    if found then
      pristine := _pluggy_fingerprint(t) = r.applied_fingerprint;
      if t.amount_cents = r.applied_amount_cents then
        t.amount_cents := r.amount_cents;
        r.applied_amount_cents := r.amount_cents;
      end if;
      if t.occurred_on = r.applied_occurred_on then
        t.occurred_on := r.occurred_on;
        r.applied_occurred_on := r.occurred_on;
      end if;
      update transactions set amount_cents = t.amount_cents, occurred_on = t.occurred_on,
        bank_invoice_month = r.bill_month, updated_at = now() where id = t.id returning * into t;
      if pristine then r.applied_fingerprint := _pluggy_fingerprint(t); end if;
    end if;
  elsif r.installment_id is not null then
    select * into i from installments where id = r.installment_id and household_id = a.household_id
      and credit_card_id = a.credit_card_id for update;
    select * into g from installment_groups where id = i.installment_group_id
      and household_id = a.household_id and credit_card_id = a.credit_card_id for update;
    if found then
      pristine := _pluggy_fingerprint(i,g) = r.applied_fingerprint;
      if i.amount_cents = r.applied_amount_cents and i.amount_cents <> r.amount_cents then
        i.amount_cents := r.amount_cents;
        r.applied_amount_cents := r.amount_cents;
        recalculate := r.applied_occurred_on is not null;
      end if;
      update installments set amount_cents = i.amount_cents, due_month = r.bill_month,
        updated_at = now() where id = i.id returning * into i;
      if recalculate then perform _pluggy_group_total(g.id); end if;
      if pristine then r.applied_fingerprint := _pluggy_fingerprint(i,g); end if;
    end if;
  end if;
  perform _pluggy_save(r);
  return true;
end $$;

create or replace function _pluggy_missing(a pluggy_accounts, r pluggy_records, complete boolean)
returns boolean language plpgsql set search_path = public, pg_temp as $$
declare
  t transactions;
  i installments;
  g installment_groups;
  removed boolean := false;
begin
  if r.state = 'conflict' then
    delete from pluggy_records where id = r.id;
    return false;
  end if;
  if complete and r.state = 'linked' and r.verified_at is null then
    if r.transaction_id is not null then
      select * into t from transactions where id = r.transaction_id and household_id = a.household_id
        and credit_card_id = a.credit_card_id for update;
      if found and _pluggy_fingerprint(t) = r.applied_fingerprint
         and not exists(select from import_item_claims where transaction_id = t.id) then
        delete from transactions where id = t.id;
        removed := true;
      end if;
    elsif r.installment_id is not null then
      select * into i from installments where id = r.installment_id and household_id = a.household_id
        and credit_card_id = a.credit_card_id for update;
      select * into g from installment_groups where id = i.installment_group_id
        and household_id = a.household_id and credit_card_id = a.credit_card_id for update;
      if found and _pluggy_fingerprint(i,g) = r.applied_fingerprint
         and not exists(select from import_item_claims where installment_group_id = g.id) then
        delete from installments where id = i.id;
        if not exists(select from installments where installment_group_id = g.id) then
          delete from installment_groups where id = g.id;
        elsif r.applied_occurred_on is not null then
          perform _pluggy_group_total(g.id);
        end if;
        removed := true;
      end if;
    end if;
  end if;
  if removed then
    -- Only user deletions leave a permanent linked tombstone.
    delete from pluggy_records where id = r.id;
  else
    update pluggy_records set missing_since = coalesce(missing_since, now()) where id = r.id;
  end if;
  return removed;
end $$;

create or replace function pluggy_apply_sync(target_connection_id uuid, target_run_id uuid, payload jsonb)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  a pluggy_accounts;
  r pluggy_records;
  op jsonb;
  action text;
  complete boolean;
  created integer := 0;
  linked integer := 0;
  updated integer := 0;
  removed integer := 0;
  conflicts integer;
  linked_plans text[] := '{}';
  updated_plans text[] := '{}';
  plan text;
begin
  perform _pluggy_lock_run(target_connection_id,target_run_id);
  select * into strict a from pluggy_accounts where connection_id = target_connection_id;
  if jsonb_typeof(payload->'complete') is distinct from 'boolean'
     or jsonb_typeof(payload->'operations') is distinct from 'array' then
    raise exception 'Invalid sync payload' using errcode = '22023';
  end if;
  complete := (payload->>'complete')::boolean;
  for op in select value from jsonb_array_elements(payload->'operations') loop
    action := op->>'type';
    if action in ('update','replace_id','missing') then
      select * into r from pluggy_records where id = (op->>'recordId')::uuid
        and pluggy_account_id = a.pluggy_account_id for update;
      if not found then raise exception 'Invalid record' using errcode = '22023'; end if;
      if action = 'missing' then
        if _pluggy_missing(a,r,complete) then removed := removed + 1; end if;
      elsif not _pluggy_update(a,r,op) then
        continue;
      end if;
    elsif action = 'dismiss' then
      perform _pluggy_dismiss(a,op->'pluggyTransactionIds');
    elsif action in ('create_transaction','create_plan','link_transaction','link_parcel',
                     'convert_transaction','add_parcel','hold') then
      if not _pluggy_ingest(a,op) then continue; end if;
      if action in ('create_transaction','create_plan') then
        created := created + 1;
      elsif action in ('link_transaction','convert_transaction') then
        linked := linked + 1;
      elsif action = 'link_parcel' then
        plan := op#>>'{entry,installment,planKey}';
        if not (plan = any(linked_plans)) then
          linked := linked + 1;
          linked_plans := array_append(linked_plans, plan);
        end if;
      end if;
    else
      raise exception 'Unknown sync operation' using errcode = '22023';
    end if;
    if action in ('update','replace_id','add_parcel') then
      plan := op#>>'{entry,installment,planKey}';
      if plan is null then
        updated := updated + 1;
      elsif not (plan = any(updated_plans)) then
        updated := updated + 1;
        updated_plans := array_append(updated_plans, plan);
      end if;
    end if;
  end loop;
  select count(distinct plan_key) + count(*) filter (where plan_key is null) into conflicts
    from pluggy_records where pluggy_account_id = a.pluggy_account_id and state = 'conflict';

  update pluggy_connections set sync_run_id = null, sync_started_at = null, last_error = null,
    activated_at = coalesce(activated_at, now()), updated_at = now(),
    last_synced_at = case when complete then now() else last_synced_at end,
    bank_updated_at = case when complete then (payload->>'bankUpdatedAt')::timestamptz else bank_updated_at end,
    consent_expires_at = case when complete then (payload->>'consentExpiresAt')::timestamptz else consent_expires_at end
  where id = target_connection_id;
  return jsonb_build_object('created',created,'linked',linked,'updated',updated,'removed',removed,'conflicts',conflicts);
exception when others then
  -- Never return an offending bank value from a cast, constraint or unique key.
  raise exception 'Pluggy sync failed' using errcode = sqlstate;
end $$;

do $$
declare
  helpers constant text := '
  _pluggy_require_member(uuid), _pluggy_lock_run(uuid,uuid),
  _pluggy_facts(pluggy_records,jsonb), _pluggy_save(pluggy_records),
  _pluggy_fingerprint(transactions), _pluggy_fingerprint(installments,installment_groups),
  _pluggy_release(pluggy_accounts,uuid,uuid), _pluggy_group_total(uuid),
  _pluggy_transaction(pluggy_accounts,pluggy_records,jsonb),
  _pluggy_new_group(pluggy_accounts,pluggy_records,jsonb),
  _pluggy_parcel(pluggy_accounts,pluggy_records,jsonb,installment_groups),
  _pluggy_ingest(pluggy_accounts,jsonb), _pluggy_dismiss(pluggy_accounts,jsonb),
  _pluggy_update(pluggy_accounts,pluggy_records,jsonb),
  _pluggy_missing(pluggy_accounts,pluggy_records,boolean)';
  rpcs constant text := '
  pluggy_connect(uuid,text,text,text,uuid,text),
  pluggy_begin_sync(uuid), pluggy_fail_sync(uuid,uuid,text), pluggy_apply_sync(uuid,uuid,jsonb),
  pluggy_verify_records(uuid,uuid[],text), pluggy_delete_plan(uuid,uuid)';
  api_role text;
begin
  execute 'revoke all on function ' || helpers || ', ' || rpcs || ' from public';
  foreach api_role in array array['anon','authenticated','service_role'] loop
    begin
      execute format('revoke all on function %s from %I', helpers, api_role);
      if api_role = 'anon' then
        execute 'revoke all on function ' || rpcs || ' from anon';
      else
        execute format('grant execute on function %s to %I', rpcs, api_role);
      end if;
    exception when undefined_object then null; end;
  end loop;
end $$;
