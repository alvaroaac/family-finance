begin;

create or replace function auth.uid() returns uuid language sql stable
as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
create or replace function auth.role() returns text language sql stable
as $$ select nullif(current_setting('request.jwt.claim.role',true),'') $$;
grant usage on schema auth to authenticated;

create function pg_temp.check_sync(ok boolean, message text) returns void
language plpgsql as $$ begin
  if ok is distinct from true then raise exception '%', message; end if;
end $$;

create function pg_temp.refused(statement text, expected text) returns void
language plpgsql as $$ begin
  begin
    execute statement;
  exception when others then
    if sqlstate = expected then return; end if;
    raise;
  end;
  raise exception 'Expected refusal (%)', expected;
end $$;

create function pg_temp.entry(key text, plan text default null, n int default null)
returns jsonb language sql as $$
  select jsonb_build_object(
    'pluggyTransactionId', key, 'pluggyBillId', null, 'status', 'PENDING',
    'kind', 'expense', 'amountCents', 421, 'occurredOn', '2091-02-10',
    'billMonth', '2091-03', 'description', 'Paper moons', 'descriptionKey', 'paper',
    'installment', case when plan is not null then jsonb_build_object(
      'number', n, 'count', 3, 'planKey', plan, 'purchasedOn', '2091-02-08') end)
$$;

create function pg_temp.op(action text, e jsonb, extra jsonb default '{}')
returns jsonb language sql as $$
  select jsonb_build_object('type', action, 'entry', e) ||
    case when action = 'create_transaction' then
      '{"category":{"categoryId":null,"subcategoryId":null}}'::jsonb else '{}'::jsonb end || extra
$$;

create function pg_temp.sync(ops jsonb, complete boolean default true)
returns jsonb language plpgsql as $$
declare
  conn uuid := current_setting('test.conn')::uuid;
  run uuid := pluggy_begin_sync(conn);
begin
  return pluggy_apply_sync(conn, run, jsonb_build_object('complete', complete,
    'operations', ops, 'bankUpdatedAt', '2091-03-01T02:00:00Z', 'consentExpiresAt', null));
end $$;

create function pg_temp.reject_op(op jsonb, code text default '22023') returns void
language sql as $$
  select pg_temp.refused(format('select pg_temp.sync(jsonb_build_array(%L::jsonb))', op), code)
$$;

insert into auth.users(id,email) values
  ('10000000-0000-0000-0000-000000000001','member@example.test'),
  ('10000000-0000-0000-0000-000000000002','other@example.test'),
  ('10000000-0000-0000-0000-000000000003','outsider@example.test');
select set_config('request.jwt.claim.role','authenticated', true);
select set_config('request.jwt.claim.sub','10000000-0000-0000-0000-000000000001', true);

do $$
declare
  h uuid := gen_random_uuid();
  other uuid := gen_random_uuid();
  card uuid := gen_random_uuid();
  spare uuid := gen_random_uuid();
  foreign_card uuid := gen_random_uuid();
  acct uuid := gen_random_uuid();
  cat uuid := gen_random_uuid();
  sub uuid := gen_random_uuid();
  foreign_cat uuid := gen_random_uuid();
  foreign_sub uuid := gen_random_uuid();
  conn uuid;
  run uuid;
  stale uuid;
  t uuid;
  p uuid;
  g uuid;
  caller uuid := auth.uid();
  outsider uuid;
  foreign_user uuid := '10000000-0000-0000-0000-000000000002';
  result jsonb;
begin
  insert into households(id,name) values (h,'Test A'),(other,'Test B');
  insert into household_members(household_id,user_id) values (h,caller),(other,foreign_user);
  insert into accounts(id,household_id,kind,name) values (acct,h,'checking','Wallet');
  insert into credit_cards(id,household_id,name) values
    (card,h,'Test'),(spare,h,'Spare'),(foreign_card,other,'Foreign');
  insert into categories(id,household_id,name) values (cat,h,'Books'),(foreign_cat,other,'Other');
  insert into subcategories(id,household_id,category_id,name) values
    (sub,h,cat,'Comics'),(foreign_sub,other,foreign_cat,'Foreign');
  perform set_config('test.category',cat::text,true);
  perform set_config('test.sub',sub::text,true);

  conn := pluggy_connect(h,'item-a','Test Bank','account-a',card,'2091-03');
  perform set_config('test.conn',conn::text,true);
  perform pg_temp.check_sync(conn = pluggy_connect(h,'item-a','Test Bank','account-a',card,'2091-04')
    and exists(select from pluggy_connections c join pluggy_accounts a on a.connection_id = c.id
      where c.id = conn and c.owner_user_id = caller and a.credit_card_id = card
        and a.pluggy_account_id = 'account-a' and a.start_bill_month = '2091-03'), 'connect replay');
  perform pg_temp.refused(format('select pluggy_connect(%L,''item-a'',''B'',''other'',%L,''2091-03'')',h,card),'23505');
  perform pg_temp.refused(format('select pluggy_connect(%L,''item-b'',''B'',''other'',%L,''2091-03'')',h,card),'23505');
  perform pg_temp.refused(format('select pluggy_connect(%L,''item-b'',''B'',''account-a'',%L,''2091-03'')',h,spare),'23505');
  perform pg_temp.refused(format('select pluggy_connect(%L,''item-b'',''B'',''other'',%L,''2091-03'')',h,foreign_card),'23503');
  perform pg_temp.refused(format('delete from credit_cards where id = %L',card),'23503');

  insert into card_bill_closures(household_id,credit_card_id,bill_month,state,updated_by_user_id)
    values (h,card,'2091-03','closed',caller);
  insert into transactions(household_id,kind,amount_cents,description,occurred_on,credit_card_id,
    bank_invoice_month,created_by_user_id)
  values (h,'expense',421,'Calendar','2091-03-02',card,'2091-03',caller) returning id into t;
  perform pg_temp.check_sync((select invoice_month='2091-03' from transactions where id=t),'closed bank month');
  update transactions set bank_invoice_month='2091-05' where id=t;
  update transactions set occurred_on='2091-01-12' where id=t;
  perform pg_temp.check_sync((select invoice_month='2091-05' from transactions where id=t),'bank month on date edit');
  update transactions set credit_card_id=spare where id=t;
  perform pg_temp.check_sync((select invoice_month='2091-01' and bank_invoice_month is null
    from transactions where id=t),'move to card');
  update transactions set bank_invoice_month='2091-04' where id=t;
  perform pg_temp.check_sync((select invoice_month='2091-04' from transactions where id=t),'bank-only update');
  update transactions set credit_card_id=null, account_id=acct where id=t;
  perform pg_temp.check_sync((select invoice_month is null and bank_invoice_month is null
    from transactions where id=t),'move to account');
  update transactions set account_id=null,credit_card_id=card,occurred_on='2091-03-12' where id=t;
  perform pg_temp.check_sync((select invoice_month='2091-04' from transactions where id=t),'normal closed bill');

  stale := pluggy_begin_sync(conn);
  perform pg_temp.check_sync(stale is not null and pluggy_begin_sync(conn) is null,'busy');
  update pluggy_connections set sync_started_at=now()-interval '11 minutes' where id=conn;
  run := pluggy_begin_sync(conn);
  perform pg_temp.check_sync(run <> stale,'recover abandoned run');
  perform pg_temp.refused(format('select pluggy_fail_sync(%L,%L,''late'')',conn,stale),'22023');
  perform pg_temp.refused(format('select pluggy_apply_sync(%L,%L,''{"complete":true,"operations":[]}'')',conn,stale),'22023');
  perform pluggy_fail_sync(conn,run,'offline');
  perform pg_temp.check_sync((select last_error='offline' and sync_run_id is null and activated_at is null
    from pluggy_connections where id=conn),'failure');
  perform pg_temp.sync('[]',false);
  perform pg_temp.check_sync((select activated_at is not null and sync_run_id is null
    and sync_started_at is null and last_error is null and last_synced_at is null
    from pluggy_connections where id=conn),'partial apply');
  update pluggy_connections set activated_at='2090-01-01' where id=conn;
  perform pg_temp.refused($sql$select pg_temp.sync(jsonb_build_array(
    pg_temp.op('create_transaction',pg_temp.entry('rollback')), '{"type":"unknown"}'::jsonb))$sql$,'22023');
  perform pg_temp.check_sync(not exists(select from pluggy_records)
    and not exists(select from transactions where description='Paper moons'),'batch rollback');

  perform set_config('request.jwt.claim.sub',foreign_user::text,true);
  insert into transactions(household_id,kind,amount_cents,description,occurred_on,credit_card_id,created_by_user_id)
    values (other,'expense',421,'Foreign','2091-02-10',foreign_card,foreign_user) returning id into t;
  insert into installment_groups(household_id,credit_card_id,description,total_amount_cents,installment_count,purchased_on,created_by_user_id)
    values (other,foreign_card,'Foreign',1263,3,'2091-02-08',foreign_user) returning id into g;
  insert into installments(household_id,credit_card_id,installment_group_id,description,number,installment_count,amount_cents,due_month,created_by_user_id)
    values (other,foreign_card,g,'Foreign',1,3,421,'2091-02',foreign_user) returning id into p;
  perform set_config('request.jwt.claim.sub',caller::text,true);
  perform pg_temp.reject_op(pg_temp.op('create_transaction',pg_temp.entry('foreign'),
    jsonb_build_object('category',jsonb_build_object('categoryId',foreign_cat,'subcategoryId',null))),'23503');
  perform pg_temp.reject_op(pg_temp.op('create_transaction',pg_temp.entry('foreign-sub'),
    jsonb_build_object('category',jsonb_build_object('categoryId',cat,'subcategoryId',foreign_sub))),'23503');
  perform pg_temp.reject_op(pg_temp.op('link_transaction',pg_temp.entry('foreign'),jsonb_build_object('transactionId',t)));
  perform pg_temp.reject_op(pg_temp.op('link_parcel',pg_temp.entry('foreign','x',1),jsonb_build_object('installmentId',p)));
  perform pg_temp.reject_op(pg_temp.op('add_parcel',pg_temp.entry('foreign','x',2),jsonb_build_object('groupId',g)));
  perform pg_temp.refused(format('select pluggy_delete_plan(%L,%L)',h,g),'22023');

  result := pg_temp.sync(jsonb_build_array(pg_temp.op('create_transaction',pg_temp.entry('first'))));
  perform pg_temp.check_sync(result='{"created":1,"updated":0,"linked":0,"removed":0,"conflicts":0}'::jsonb
    and (select last_synced_at is not null and activated_at='2090-01-01' and bank_updated_at='2091-03-01T02:00:00Z'
      from pluggy_connections where id=conn),'complete apply');
  run := pluggy_begin_sync(conn);
  select id into t from pluggy_records where pluggy_transaction_id='first';
  foreach outsider in array array[foreign_user,'10000000-0000-0000-0000-000000000003'::uuid,null::uuid] loop
    perform set_config('request.jwt.claim.sub',coalesce(outsider::text,''),true);
    if outsider is null then perform set_config('request.jwt.claim.role','service_role',true); end if;
    perform pg_temp.refused(format('select pluggy_connect(%L,''item-z'',''B'',''z'',%L,''2091-03'')',h,spare),'42501');
    perform pg_temp.refused(format('select pluggy_begin_sync(%L)',conn),'42501');
    perform pg_temp.refused(format('select pluggy_apply_sync(%L,%L,''{"complete":true,"operations":[]}'')',conn,run),'42501');
    perform pg_temp.refused(format('select pluggy_fail_sync(%L,%L,''error'')',conn,run),'42501');
    perform pg_temp.refused(format('select pluggy_verify_records(%L,array[%L::uuid],''user'')',h,t),'42501');
    perform pg_temp.refused(format('select pluggy_delete_plan(%L,%L)',h,g),'42501');
  end loop;
  perform set_config('request.jwt.claim.role','authenticated',true);
  perform set_config('request.jwt.claim.sub',caller::text,true);
  perform pluggy_fail_sync(conn,run,'test');

  -- Even with a valid run on the caller's own connection, IDs from another
  -- household cannot be updated, dismissed, verified or reused.
  perform set_config('request.jwt.claim.sub',foreign_user::text,true);
  conn := pluggy_connect(other,'item-b','Test Bank','account-b',foreign_card,'2091-03');
  perform set_config('test.conn',conn::text,true);
  perform pg_temp.reject_op(pg_temp.op('update',pg_temp.entry('first'),jsonb_build_object('recordId',t)));
  perform pg_temp.reject_op(pg_temp.op('create_transaction',pg_temp.entry('first')));
  perform pg_temp.reject_op('{"type":"dismiss","pluggyTransactionIds":["first"]}');
  perform pg_temp.refused(format('select pluggy_verify_records(%L,array[%L::uuid],''user'')',other,t),'22023');
  perform set_config('request.jwt.claim.sub',caller::text,true);
  perform set_config('test.conn',(select id::text from pluggy_connections where household_id=h),true);
end $$;

set local role authenticated;
select pg_temp.check_sync((select count(*)=1 from pluggy_connections)
  and (select count(*)=1 from pluggy_accounts) and (select count(*)=1 from pluggy_records),'member select');
select pg_temp.check_sync(not exists (
  select from unnest(array['pluggy_connections','pluggy_accounts','pluggy_records']) tab
  where has_table_privilege(tab,'INSERT,UPDATE,DELETE,TRUNCATE')
), 'direct write grants');
select pg_temp.check_sync(not exists (
  select from pg_proc where proname like 'pluggy_%' and has_function_privilege('anon',oid,'execute')
), 'anonymous RPC');
select pg_temp.check_sync(not exists (
  select from pg_proc where proname ~ '^_pluggy_' and has_function_privilege(oid,'execute')
), 'internal helper exposed');
select set_config('request.jwt.claim.sub','10000000-0000-0000-0000-000000000002',true);
select pg_temp.check_sync(not exists(select from pluggy_connections where id=current_setting('test.conn')::uuid)
  and not exists(select from pluggy_accounts where connection_id=current_setting('test.conn')::uuid)
  and not exists(select from pluggy_records),'foreign select');
select set_config('request.jwt.claim.sub','10000000-0000-0000-0000-000000000001',true);

do $$
declare
  a pluggy_accounts;
  r pluggy_records;
  t uuid;
  data jsonb;
  ops jsonb;
  result jsonb;
  change text;
begin
  select * into strict a from pluggy_accounts;
  select * into strict r from pluggy_records where pluggy_transaction_id='first';
  perform pg_temp.check_sync((select invoice_month='2091-03' and bank_invoice_month='2091-03'
    and created_by_user_id=auth.uid() and responsibility_scope='household' from transactions
    where id=r.transaction_id) and r.verified_at is null,'created transaction');
  data := pg_temp.entry('first') || '{"amountCents":430,"occurredOn":"2091-02-11","billMonth":"2091-04"}';
  ops := jsonb_build_array(pg_temp.op('update',data,jsonb_build_object('recordId',r.id)));
  result := pg_temp.sync(ops);
  perform pg_temp.check_sync(result->>'updated'='1' and (select amount_cents=430 and occurred_on='2091-02-11'
    and invoice_month='2091-04' from transactions where id=r.transaction_id),'apply bank changes');
  data := data || '{"pluggyTransactionId":"replacement","status":"POSTED","pluggyBillId":"bill"}';
  ops := jsonb_build_array(pg_temp.op('replace_id',data,jsonb_build_object('recordId',r.id)));
  result := pg_temp.sync(ops);
  perform pg_temp.check_sync(result->>'updated'='1' and (select transaction_id=r.transaction_id
    and status='POSTED' and pluggy_bill_id='bill' and pluggy_transaction_id='replacement'
    from pluggy_records where id=r.id),'replace ID');
  perform pg_temp.check_sync(pg_temp.sync(ops)->>'updated'='0','replace replay');
  data := data || '{"pluggyTransactionId":"id-only"}';
  result := pg_temp.sync(jsonb_build_array(pg_temp.op('replace_id',data,jsonb_build_object('recordId',r.id))));
  perform pg_temp.check_sync(result->>'updated'='0' and (select pluggy_transaction_id='id-only'
    and transaction_id=r.transaction_id from pluggy_records where id=r.id),'replace ID only');
  ops := jsonb_build_array(jsonb_build_object('type','missing','recordId',r.id));
  perform pg_temp.sync(ops,false);
  perform pg_temp.check_sync((select missing_since is not null and transaction_id is not null
    from pluggy_records where id=r.id),'partial missing');
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('update',data,jsonb_build_object('recordId',r.id))));
  perform pg_temp.check_sync((select missing_since is null from pluggy_records where id=r.id),'return clears missing');
  result := pg_temp.sync(ops);
  perform pg_temp.check_sync(result->>'removed'='1' and not exists(select from transactions
    where id=r.transaction_id),'remove untouched after bank changes');

  result := pg_temp.sync(jsonb_build_array(pg_temp.op('create_transaction',
    pg_temp.entry('refund') || '{"kind":"income"}')));
  perform pg_temp.check_sync(result->>'created'='1' and exists(select from pluggy_records rec
    join transactions tx on tx.id=rec.transaction_id where rec.pluggy_transaction_id='refund'
      and rec.kind='income' and tx.kind='income' and tx.credit_card_id=a.credit_card_id
      and tx.amount_cents=421 and tx.invoice_month='2091-03' and tx.bank_invoice_month='2091-03'),
    'card income');

  -- Each field alone must protect a row, even across another bank update.
  foreach change in array array['amount_cents=998','occurred_on=''2091-02-18''','description=''Handwritten''',
    'category_id=null','subcategory_id=current_setting(''test.sub'')::uuid',
    'responsibility_scope=''user'',responsible_user_id=auth.uid()'] loop
    data := pg_temp.entry('edit-'||left(change,4));
    perform pg_temp.sync(jsonb_build_array(pg_temp.op('create_transaction',data,jsonb_build_object(
      'category',jsonb_build_object('categoryId',current_setting('test.category'),'subcategoryId',null)))));
    select * into strict r from pluggy_records where pluggy_transaction_id=data->>'pluggyTransactionId';
    execute format('update transactions set %s where id=$1',change) using r.transaction_id;
    perform pg_temp.sync(jsonb_build_array(pg_temp.op('update',
      data || '{"amountCents":512,"occurredOn":"2091-02-15","description":"New text"}',
      jsonb_build_object('recordId',r.id))));
    perform pg_temp.sync(jsonb_build_array(jsonb_build_object('type','missing','recordId',r.id)));
    perform pg_temp.check_sync((select rec.missing_since is not null and rec.amount_cents=512
      and rec.occurred_on='2091-02-15'
      and tx.amount_cents=case when change like 'amount%' then 998 else 512 end
      and tx.occurred_on=case when change like 'occurred%' then date '2091-02-18' else date '2091-02-15' end
      and tx.description=case when change like 'description%' then 'Handwritten' else 'Paper moons' end
      and (tx.category_id is null)=(change like 'category%')
      and (tx.subcategory_id is not null)=(change like 'subcategory%')
      and (tx.responsibility_scope='user')=(change like 'responsibility%')
      from pluggy_records rec join transactions tx on tx.id=rec.transaction_id
      where rec.id=r.id),'protect edit '||split_part(change,'=',1));
  end loop;

  ops := jsonb_build_array(jsonb_build_object('type','hold','entries',jsonb_build_array(pg_temp.entry('keep'))),
    jsonb_build_object('type','hold','entries',jsonb_build_array(pg_temp.entry('link'))),
    jsonb_build_object('type','hold','entries',jsonb_build_array(pg_temp.entry('drop'))),
    jsonb_build_object('type','hold','entries',jsonb_build_array(pg_temp.entry('gone'))));
  perform pg_temp.check_sync(pg_temp.sync(ops)->>'conflicts'='4','hold');
  select * into strict r from pluggy_records where pluggy_transaction_id='gone';
  perform pg_temp.sync(jsonb_build_array(jsonb_build_object('type','missing','recordId',r.id)));
  perform pg_temp.check_sync(not exists(select from pluggy_records where id=r.id),'missing conflict');
  insert into transactions(household_id,credit_card_id,kind,description,amount_cents,occurred_on,created_by_user_id)
    values(a.household_id,a.credit_card_id,'expense','Typed',421,'2091-02-07',auth.uid()) returning id into t;
  ops := jsonb_build_array(pg_temp.op('create_transaction',pg_temp.entry('keep')),
    pg_temp.op('link_transaction',pg_temp.entry('link'),jsonb_build_object('transactionId',t)),
    '{"type":"dismiss","pluggyTransactionIds":["drop"]}'::jsonb);
  result := pg_temp.sync(ops,false);
  perform pg_temp.check_sync(result='{"created":1,"linked":1,"updated":0,"removed":0,"conflicts":0}'::jsonb
    and not exists(select from pluggy_records where held_description is not null),'resolve conflicts');
  perform pg_temp.check_sync(pg_temp.sync(ops,false)='{"created":0,"linked":0,"updated":0,"removed":0,"conflicts":0}'::jsonb,'replay');
  perform pg_temp.reject_op(pg_temp.op('link_transaction',pg_temp.entry('double'),jsonb_build_object('transactionId',t)),'23505');
  select * into strict r from pluggy_records where pluggy_transaction_id='link';
  perform pg_temp.check_sync(r.applied_occurred_on is null and r.verified_by='link'
    and (select occurred_on='2091-02-07' and invoice_month='2091-03' from transactions where id=t),'link');
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('update',pg_temp.entry('link') ||
    '{"occurredOn":"2091-02-12","billMonth":"2091-06"}',jsonb_build_object('recordId',r.id))));
  perform pg_temp.check_sync((select occurred_on='2091-02-07' and invoice_month='2091-06'
    and description='Typed' from transactions where id=t),'preserve linked date');
  delete from transactions where id=t;
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('update',pg_temp.entry('link') ||
    '{"amountCents":776}',jsonb_build_object('recordId',r.id))));
  perform pg_temp.check_sync((select transaction_id is null and state='linked' and amount_cents=776
    from pluggy_records where id=r.id),'deleted link');
  select * into strict r from pluggy_records where pluggy_transaction_id='drop';
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('update',pg_temp.entry('drop') ||
    '{"amountCents":778}',jsonb_build_object('recordId',r.id)),
    jsonb_build_object('type','missing','recordId',r.id), pg_temp.op('create_transaction',pg_temp.entry('drop'))));
  perform pg_temp.check_sync((select missing_since is not null and state='dismissed' and amount_cents=778
    and transaction_id is null from pluggy_records where id=r.id),'dismissed stays dismissed');

  select * into strict r from pluggy_records where pluggy_transaction_id='keep';
  perform pg_temp.refused(format('select pluggy_verify_records(%L,array[%L::uuid],''link'')',a.household_id,r.id),'22023');
  perform pg_temp.check_sync(pluggy_verify_records(a.household_id,array[r.id],'ofx')=1,'verify ofx');
  perform pg_temp.check_sync(pluggy_verify_records(a.household_id,array[r.id],'user')=0,'verify once');
  perform pg_temp.sync(jsonb_build_array(jsonb_build_object('type','missing','recordId',r.id)));
  perform pg_temp.check_sync((select verified_by='ofx' and transaction_id is not null and missing_since is not null
    from pluggy_records where id=r.id),'verified missing');

  perform pg_temp.reject_op(pg_temp.op('create_transaction',pg_temp.entry('bad') - 'installment'));
  perform pg_temp.reject_op(pg_temp.op('create_transaction',pg_temp.entry('bad'),'{"category":{}}'));
  perform pg_temp.reject_op(pg_temp.op('create_transaction',pg_temp.entry('bad') || '{"occurredOn":"tomorrow"}'));

  -- A close match may differ at link time. A status change must not adopt
  -- that difference as if sync wrote the typed value.
  insert into transactions(household_id,credit_card_id,kind,description,amount_cents,occurred_on,created_by_user_id)
    values(a.household_id,a.credit_card_id,'expense','Close',426,'2091-02-07',auth.uid()) returning id into t;
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('link_transaction',pg_temp.entry('close'),
    jsonb_build_object('transactionId',t))));
  select * into strict r from pluggy_records where pluggy_transaction_id='close';
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('update',pg_temp.entry('close') ||
    '{"status":"POSTED"}',jsonb_build_object('recordId',r.id))));
  perform pg_temp.check_sync((select amount_cents=426 from transactions where id=t),'preserve differing linked amount');

  -- The entry was edited after it was matched.
  insert into transactions(household_id,credit_card_id,kind,description,amount_cents,occurred_on,created_by_user_id)
    values(a.household_id,a.credit_card_id,'expense','Edited',432,'2091-02-10',auth.uid()) returning id into t;
  perform pg_temp.reject_op(pg_temp.op('link_transaction',pg_temp.entry('stale'),jsonb_build_object('transactionId',t)));
  update transactions set amount_cents=431,occurred_on='2091-02-04' where id=t;
  perform pg_temp.reject_op(pg_temp.op('link_transaction',pg_temp.entry('stale'),jsonb_build_object('transactionId',t)));
  update transactions set occurred_on='2091-02-05' where id=t;
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('link_transaction',pg_temp.entry('stale'),
    jsonb_build_object('transactionId',t))));

  -- A purchase the bank dropped and sent again under another ID.
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('create_transaction',pg_temp.entry('left'))));
  select * into strict r from pluggy_records where pluggy_transaction_id='left';
  perform pluggy_verify_records(a.household_id,array[r.id],'user');
  perform pg_temp.sync(jsonb_build_array(jsonb_build_object('type','missing','recordId',r.id)));
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('link_transaction',pg_temp.entry('back'),
    jsonb_build_object('transactionId',r.transaction_id))));
  perform pg_temp.check_sync(not exists(select from pluggy_records where id=r.id)
    and (select transaction_id=r.transaction_id and applied_occurred_on='2091-02-10' and missing_since is null
      from pluggy_records where pluggy_transaction_id='back'),'relink returned purchase');
end $$;

do $$
declare
  a pluggy_accounts;
  r pluggy_records;
  g uuid;
  t uuid;
  p uuid;
  entries jsonb := jsonb_build_array(pg_temp.entry('part2','plan',2),pg_temp.entry('part3','plan',3));
  ops jsonb;
  result jsonb;
begin
  select * into strict a from pluggy_accounts;
  ops := jsonb_build_array(jsonb_build_object('type','hold','entries',entries));
  perform pg_temp.sync(ops);
  ops := jsonb_set(ops,'{0,entries,0,amountCents}','442');
  result := pg_temp.sync(ops);
  perform pg_temp.check_sync(result->>'conflicts'='1' and (select held_description='Paper moons'
    and amount_cents=442 and installment_number=2 and purchased_on='2091-02-08'
    from pluggy_records where pluggy_transaction_id='part2'),'refresh held plan');
  perform pg_temp.check_sync(pg_temp.sync('[]')->>'conflicts'='1','count waiting plans');
  ops := jsonb_build_array(jsonb_build_object('type','create_plan','entries',entries,
    'totalAmountCents',1263,'category','{"categoryId":null,"subcategoryId":null}'::jsonb));
  result := pg_temp.sync(ops,false);
  perform pg_temp.check_sync(result->>'created'='1' and result->>'conflicts'='0'
    and (select count(*)=2 and bool_and(due_month='2091-03' and created_by_user_id=auth.uid()
      and responsibility_scope='household') from installments),'create partial plan');
  perform pg_temp.check_sync(pg_temp.sync(ops)->>'created'='0','plan replay');
  select * into strict r from pluggy_records where pluggy_transaction_id='part2';
  select installment_group_id into g from installments where id=r.installment_id;
  ops := jsonb_build_array(pg_temp.op('add_parcel',pg_temp.entry('part1','plan',1),jsonb_build_object('groupId',g)));
  perform pg_temp.check_sync(pg_temp.sync(ops)->>'updated'='1','add parcel');
  perform pg_temp.check_sync((select total_amount_cents=1263 from installment_groups where id=g),
    'earlier parcel already estimated');
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('update',pg_temp.entry('part2','plan',2) ||
    '{"billMonth":"2091-05","amountCents":499}',jsonb_build_object('recordId',r.id))));
  perform pg_temp.check_sync((select total_amount_cents=1341 from installment_groups where id=g)
    and (select amount_cents=499 and due_month='2091-05' from installments where id=r.installment_id),'parcel delta');
  result := pg_temp.sync(jsonb_build_array(jsonb_build_object('type','missing','recordId',r.id)));
  perform pg_temp.check_sync(result->>'removed'='1' and not exists(select from pluggy_records where id=r.id)
    and not exists(select from installments where id=r.installment_id)
    and (select count(*)=2 from installments where installment_group_id=g),'remove one parcel');
  perform pg_temp.check_sync((select total_amount_cents=842 from installment_groups where id=g),
    'subtract removed parcel');
  select jsonb_agg(jsonb_build_object('type','missing','recordId',id)) into ops
    from pluggy_records where plan_key='plan';
  perform pg_temp.sync(ops);
  perform pg_temp.check_sync(not exists(select from installment_groups where id=g),'last parcel cleanup');

  entries := jsonb_build_array(pg_temp.entry('grow1','grow',1),pg_temp.entry('grow2','grow',2));
  perform pg_temp.sync(jsonb_build_array(jsonb_build_object('type','create_plan','entries',entries,
    'totalAmountCents',842,'category','{"categoryId":null,"subcategoryId":null}'::jsonb)));
  select * into strict r from pluggy_records where pluggy_transaction_id='grow1';
  select installment_group_id into g from installments where id=r.installment_id;
  ops := jsonb_build_array(
    pg_temp.op('update',entries->0 || '{"status":"POSTED"}',jsonb_build_object('recordId',r.id)),
    pg_temp.op('replace_id',entries->1 || '{"pluggyTransactionId":"new2","billMonth":"2091-04"}',
      jsonb_build_object('recordId',(select id from pluggy_records where pluggy_transaction_id='grow2'))),
    pg_temp.op('add_parcel',pg_temp.entry('grow3','grow',3) || '{"amountCents":425}',jsonb_build_object('groupId',g)));
  result := pg_temp.sync(ops);
  perform pg_temp.check_sync(result->>'updated'='1' and (select status='POSTED' from pluggy_records where id=r.id)
    and exists(select from pluggy_records where pluggy_transaction_id='new2' and bill_month='2091-04')
    and (select count(*)=3 from installments where installment_group_id=g),'count updated plan once');
  perform pg_temp.check_sync((select total_amount_cents=1267 from installment_groups where id=g),
    'add later parcel to total');
  perform pg_temp.check_sync(pg_temp.sync(ops)->>'updated'='0','updated plan replay');
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('update',pg_temp.entry('grow1') ||
    '{"status":"POSTED","billMonth":"2091-05"}',jsonb_build_object('recordId',r.id))));
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('update',pg_temp.entry('grow3','moved',2) ||
    '{"amountCents":425,"status":"POSTED"}',jsonb_build_object('recordId',
      (select id from pluggy_records where pluggy_transaction_id='grow3')))));
  perform pg_temp.check_sync((select plan_key='grow' and installment_number=1 and installment_count=3
      and bill_month='2091-05' and installment_id=r.installment_id from pluggy_records where id=r.id)
    and (select plan_key='grow' and installment_number=3 and status='POSTED'
      from pluggy_records where pluggy_transaction_id='grow3'),'keep plan when installment data changes');

  insert into installment_groups(household_id,credit_card_id,description,total_amount_cents,installment_count,purchased_on,created_by_user_id)
    values (a.household_id,a.credit_card_id,'Manual',1263,3,'2091-02-06',auth.uid()) returning id into g;
  insert into installments(household_id,credit_card_id,installment_group_id,description,number,installment_count,amount_cents,due_month,created_by_user_id)
    select a.household_id,a.credit_card_id,g,'Manual',n,3,421,'2091-02',auth.uid() from generate_series(1,2) n;
  select jsonb_agg(pg_temp.op('link_parcel',pg_temp.entry('old'||number,'typed',number),
    jsonb_build_object('installmentId',id))) into ops from installments where installment_group_id=g;
  result := pg_temp.sync(ops);
  perform pg_temp.check_sync(result->>'linked'='1' and (select bool_and(i.due_month='2091-03'
    and rec.verified_by='link' and rec.applied_occurred_on is null) from installments i
    join pluggy_records rec on rec.installment_id=i.id where i.installment_group_id=g),'link plan once');
  select id into p from installments where installment_group_id=g and number=1;
  perform pg_temp.reject_op(pg_temp.op('link_parcel',pg_temp.entry('other','other',1),jsonb_build_object('installmentId',p)),'23505');
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('add_parcel',pg_temp.entry('old3','typed',3),jsonb_build_object('groupId',g))));
  perform pg_temp.refused(format('select pluggy_delete_plan(%L,%L)',a.household_id,g),'22023');
  perform pg_temp.check_sync((select total_amount_cents=1263 from installment_groups where id=g),'typed plan addition');
  select * into strict r from pluggy_records where pluggy_transaction_id='old3';
  result := pg_temp.sync(jsonb_build_array(jsonb_build_object('type','missing','recordId',r.id)));
  perform pg_temp.check_sync(result->>'removed'='1' and (select total_amount_cents=1263
    from installment_groups where id=g),'typed plan removal');
  select * into strict r from pluggy_records where pluggy_transaction_id='old1';
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('update',pg_temp.entry('old1','typed',1) ||
    '{"amountCents":505}',jsonb_build_object('recordId',r.id))));
  perform pg_temp.check_sync((select amount_cents=505 from installments where id=r.installment_id)
    and (select total_amount_cents=1263 from installment_groups where id=g),'typed plan amount change');

  insert into transactions(household_id,credit_card_id,kind,description,amount_cents,occurred_on,
    category_id,subcategory_id,responsibility_scope,responsible_user_id,created_by_user_id)
    values(a.household_id,a.credit_card_id,'expense','My label',1263,'2091-02-07',
      current_setting('test.category')::uuid,current_setting('test.sub')::uuid,'user',auth.uid(),auth.uid())
    returning id into t;
  entries := jsonb_build_array(pg_temp.entry('c1','convert',1),pg_temp.entry('c2','convert',2));
  perform pg_temp.sync(jsonb_build_array(jsonb_build_object('type','hold','entries',entries)));
  ops := jsonb_build_array(jsonb_build_object('type','convert_transaction','entries',entries,
    'transactionId',t,'totalAmountCents',1263));
  result := pg_temp.sync(ops,false);
  perform pg_temp.check_sync(result->>'linked'='1' and result->>'conflicts'='0'
    and not exists(select from transactions where id=t) and (select count(*)=2 and bool_and(
      i.description='My label' and i.category_id=current_setting('test.category')::uuid
      and i.subcategory_id=current_setting('test.sub')::uuid and i.responsible_user_id=auth.uid()
      and i.responsibility_scope='user' and rec.held_description is null)
      from installments i join pluggy_records rec on rec.installment_id=i.id where rec.plan_key='convert'),
    'convert typed entry');
  perform pg_temp.check_sync(pg_temp.sync(ops,false)->>'linked'='0','conversion replay');
  perform pg_temp.reject_op(jsonb_build_object('type','convert_transaction',
    'entries',jsonb_build_array(pg_temp.entry('x1','absent',1)),'transactionId',t,'totalAmountCents',1263));

  -- Parcels 1 and 3 have a gap between them. Only parcels before the first one
  -- are estimated, whatever the order they arrive in.
  perform pg_temp.sync(jsonb_build_array(jsonb_build_object('type','create_plan',
    'entries',jsonb_build_array(pg_temp.entry('gap3','gap',3)),'totalAmountCents',1263,
    'category','{"categoryId":null,"subcategoryId":null}'::jsonb)));
  select i.installment_group_id into strict g from installments i
    join pluggy_records rec on rec.installment_id=i.id where rec.pluggy_transaction_id='gap3';
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('add_parcel',pg_temp.entry('gap1','gap',1),jsonb_build_object('groupId',g))));
  perform pg_temp.check_sync((select total_amount_cents=842 from installment_groups where id=g),'total with a gap');
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('add_parcel',pg_temp.entry('gap2','gap',2),jsonb_build_object('groupId',g))));
  perform pg_temp.check_sync((select total_amount_cents=1263 from installment_groups where id=g),'total after the gap closes');

  entries := jsonb_build_array(pg_temp.entry('del1','delete',1),pg_temp.entry('del2','delete',2));
  perform pg_temp.sync(jsonb_build_array(jsonb_build_object('type','create_plan','entries',entries,
    'totalAmountCents',1263,'category','{"categoryId":null,"subcategoryId":null}'::jsonb)));
  select * into strict r from pluggy_records where pluggy_transaction_id='del1';
  select installment_group_id into g from installments where id=r.installment_id;
  perform pg_temp.check_sync(pluggy_verify_records(a.household_id,array[r.id],'user')=1,'verify user');
  update installments set amount_cents=500 where id=r.installment_id;
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('update',pg_temp.entry('del1','delete',1) ||
    '{"amountCents":615}',jsonb_build_object('recordId',r.id))));
  perform pg_temp.check_sync((select amount_cents=500 from installments where id=r.installment_id)
    and (select total_amount_cents=1263 from installment_groups where id=g),'preserve edited parcel');
  perform pg_temp.sync(jsonb_build_array(jsonb_build_object('type','missing','recordId',r.id)));
  perform pg_temp.sync(jsonb_build_array(pg_temp.op('link_parcel',pg_temp.entry('del1b','delete',1),
    jsonb_build_object('installmentId',r.installment_id))));
  perform pg_temp.check_sync(not exists(select from pluggy_records where id=r.id)
    and (select installment_id=r.installment_id and applied_occurred_on is not null
      from pluggy_records where pluggy_transaction_id='del1b'),'relink returned parcel');
  update installment_groups set purchase_description='My purchase' where id=g;
  perform pg_temp.sync(jsonb_build_array(jsonb_build_object('type','missing','recordId',
    (select id from pluggy_records where pluggy_transaction_id='del2'))));
  perform pg_temp.check_sync((select missing_since is not null and installment_id is not null
    from pluggy_records where pluggy_transaction_id='del2'),'protect plan label');
  perform pluggy_delete_plan(a.household_id,g);
  perform pg_temp.check_sync(not exists(select from installment_groups where id=g)
    and (select count(*)=2 and bool_and(state='dismissed' and installment_id is null)
      from pluggy_records where plan_key='delete'),'delete synced plan');
end $$;

-- Seed imports as the database owner. Exercise the RPCs as a member.
reset role;
do $$
declare
  a pluggy_accounts;
  batch uuid;
  claim uuid;
  t uuid;
  g uuid;
  r pluggy_records;
  ops jsonb;
  result jsonb;
begin
  select * into strict a from pluggy_accounts where connection_id=current_setting('test.conn')::uuid;
  insert into import_batches(household_id,source,created_by_user_id)
    values (a.household_id,'nubank_csv',auth.uid()) returning id into batch;
  insert into transactions(household_id,credit_card_id,kind,description,amount_cents,occurred_on,
    created_by_user_id,import_batch_id)
    values (a.household_id,a.credit_card_id,'expense','Imported',1263,'2091-02-07',auth.uid(),batch)
    returning id into t;
  insert into import_item_claims(household_id,source,fingerprint_version,base_fingerprint,occurrence_no,
    artifact_kind,import_batch_id,transaction_id)
    values (a.household_id,'nubank_csv',1,repeat('a',64),1,'transaction',batch,t) returning id into claim;
  insert into import_rows(household_id,import_batch_id,claim_id,transaction_id)
    values (a.household_id,batch,claim,t);
  insert into bot_interactions(household_id,transaction_id) values (a.household_id,t);

  set local role authenticated;
  result := pg_temp.sync(jsonb_build_array(jsonb_build_object('type','convert_transaction',
    'entries',jsonb_build_array(pg_temp.entry('import1','imported',1),pg_temp.entry('import2','imported',2)),
    'transactionId',t,'totalAmountCents',1263)));
  set constraints import_item_claim_artifact_check immediate;
  select i.installment_group_id into strict g from installments i join pluggy_records rec on rec.installment_id=i.id
    where rec.pluggy_transaction_id='import1';
  perform pg_temp.check_sync(result->>'linked'='1' and not exists(select from transactions where id=t)
    and exists(select from import_item_claims where id=claim and artifact_kind='installment_group'
      and transaction_id is null and installment_group_id=g),'transfer import claim on conversion');

  perform pg_temp.sync(jsonb_build_array(pg_temp.op('create_transaction',pg_temp.entry('claimed'))));
  select * into strict r from pluggy_records where pluggy_transaction_id='claimed';
  reset role;
  insert into import_item_claims(household_id,source,fingerprint_version,base_fingerprint,occurrence_no,
    artifact_kind,import_batch_id,transaction_id)
    values (a.household_id,'nubank_csv',1,repeat('b',64),1,'transaction',batch,r.transaction_id);
  set local role authenticated;
  result := pg_temp.sync(jsonb_build_array(jsonb_build_object('type','missing','recordId',r.id)));
  perform pg_temp.check_sync(result->>'removed'='0' and (select transaction_id=r.transaction_id
    and missing_since is not null from pluggy_records where id=r.id),'protect claimed transaction');

  perform pg_temp.sync(jsonb_build_array(jsonb_build_object('type','create_plan',
    'entries',jsonb_build_array(pg_temp.entry('claimed1','claimed-plan',1),pg_temp.entry('claimed2','claimed-plan',2)),
    'totalAmountCents',842,'category','{"categoryId":null,"subcategoryId":null}'::jsonb)));
  select i.installment_group_id into strict g from installments i join pluggy_records rec on rec.installment_id=i.id
    where rec.pluggy_transaction_id='claimed1';
  reset role;
  insert into import_item_claims(household_id,source,fingerprint_version,base_fingerprint,occurrence_no,
    artifact_kind,import_batch_id,installment_group_id)
    values (a.household_id,'nubank_csv',1,repeat('c',64),1,'installment_group',batch,g);
  set local role authenticated;
  perform pg_temp.refused(format('select pluggy_delete_plan(%L,%L)',a.household_id,g),'23503');
  select jsonb_agg(jsonb_build_object('type','missing','recordId',id)) into ops
    from pluggy_records where plan_key='claimed-plan';
  result := pg_temp.sync(ops);
  perform pg_temp.check_sync(result->>'removed'='0' and (select count(*)=2 and bool_and(rec.missing_since is not null)
    from installments i join pluggy_records rec on rec.installment_id=i.id where i.installment_group_id=g)
    and (select total_amount_cents=842 from installment_groups where id=g),'protect all claimed parcels');
end $$;

rollback;
