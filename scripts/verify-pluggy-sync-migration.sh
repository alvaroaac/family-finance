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
