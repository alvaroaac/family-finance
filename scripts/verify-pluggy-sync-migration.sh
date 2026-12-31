#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

name="family-finance-pluggy-sync-verify-${PPID}-${RANDOM}"
cleanup() { docker stop "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run --rm -d --name "$name" -e POSTGRES_PASSWORD=postgres postgres:17-alpine >/dev/null
ready=false
for _ in $(seq 1 60); do
  if docker exec "$name" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
if [[ "$ready" != "true" ]]; then
  docker logs "$name" >&2 || true
  echo "postgres did not become ready" >&2
  exit 1
fi

docker exec "$name" psql -v ON_ERROR_STOP=1 -U postgres -c \
  "create schema auth; create role anon nologin; create role authenticated nologin; create role service_role nologin; create table auth.users(id uuid primary key, email text, email_confirmed_at timestamptz); create function auth.uid() returns uuid language sql stable as 'select null::uuid'; create function auth.role() returns text language sql stable as 'select ''authenticated''::text';" >/dev/null

for file in supabase/migrations/*.sql; do
  docker exec -i "$name" psql -X -v ON_ERROR_STOP=1 -1 -U postgres -f - < "$file" >/dev/null
done

docker exec -i "$name" psql -X -v ON_ERROR_STOP=1 -1 -U postgres -f - \
  < supabase/migrations/202612230000_pluggy_sync.sql >/dev/null
docker exec -i "$name" psql -X -v ON_ERROR_STOP=1 -U postgres -f - \
  < packages/db/test/pluggy-sync-functional.sql >/dev/null

# Two syncs started at once: the first holds its transaction open, so the second
# waits on the row and must then come back without a run. The functional file
# rolls back, so this part saves its own rows (the container is thrown away).
docker exec -i "$name" psql -X -v ON_ERROR_STOP=1 -U postgres >/dev/null <<'SQL'
create or replace function auth.uid() returns uuid language sql stable
as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
insert into auth.users(id,email) values
  ('10000000-0000-0000-0000-000000000009','race@example.test');
insert into households(id,name) values
  ('20000000-0000-0000-0000-000000000009','Race');
insert into household_members(household_id,user_id,display_name) values
  ('20000000-0000-0000-0000-000000000009','10000000-0000-0000-0000-000000000009','Race');
insert into credit_cards(id,household_id,name) values
  ('30000000-0000-0000-0000-000000000009','20000000-0000-0000-0000-000000000009','Race');
set request.jwt.claim.sub = '10000000-0000-0000-0000-000000000009';
select pluggy_connect('20000000-0000-0000-0000-000000000009','race-item','Race',
  'race-account','30000000-0000-0000-0000-000000000009','2091-03');
SQL
begin_sync() {
  docker exec "$name" psql -X -qAt -v ON_ERROR_STOP=1 -U postgres \
    -c "set request.jwt.claim.sub = '10000000-0000-0000-0000-000000000009'" \
    -c "begin" \
    -c "select 'run=' || coalesce(pluggy_begin_sync(id)::text, 'none') from pluggy_connections where item_id = 'race-item'" \
    -c "select pg_sleep($1)" -c "commit"
}
first="$(mktemp)"
begin_sync 3 >"$first" &
first_pid=$!
sleep 1
second="$(begin_sync 0)"
wait "$first_pid"
if ! grep -Eq '^run=[0-9a-f-]{36}$' "$first" || ! grep -qx 'run=none' <<<"$second"; then
  echo "concurrent pluggy_begin_sync: first=$(tr '\n' ' ' <"$first") second=$second" >&2
  exit 1
fi
rm -f "$first"

# Reapply without Supabase role names and check that PUBLIC still loses access.
docker exec -i "$name" psql -X -v ON_ERROR_STOP=1 -U postgres \
  -c 'begin;
      alter role anon rename to test_anon;
      alter role authenticated rename to test_authenticated;
      alter role service_role rename to test_service;
      grant select on pluggy_records to public;
      grant execute on function pluggy_begin_sync(uuid), _pluggy_require_member(uuid) to public;' \
  -f - -c "do \$\$ begin
    if has_table_privilege('test_anon','pluggy_records','select')
      or has_function_privilege('test_anon','pluggy_begin_sync(uuid)','execute')
      or has_function_privilege('test_anon','_pluggy_require_member(uuid)','execute') then
      raise exception 'PUBLIC retained Pluggy privileges';
    end if;
  end \$\$; rollback;" < supabase/migrations/202612230000_pluggy_sync.sql >/dev/null

echo "Pluggy sync migration apply/reapply and functional assertions passed"
