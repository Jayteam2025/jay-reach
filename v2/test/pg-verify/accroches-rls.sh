#!/usr/bin/env bash
# Tâche 2 de l'accroche IA : preuve, sur un vrai Postgres 16, de la RLS et des contraintes de `accroches`
# et `ton_exemples`. Conteneur jetable.
#
# Usage : bash test/pg-verify/accroches-rls.sh
set -uo pipefail
DOCKER="$(command -v docker || echo /usr/local/bin/docker)"
DIR="$(cd "$(dirname "$0")/../.." && pwd)"
CT=jr_accroches_rls
T="[accroches-rls]"

"$DOCKER" info >/dev/null 2>&1 || { echo "$T DAEMON_FAIL"; exit 3; }
"$DOCKER" rm -f -v "$CT" >/dev/null 2>&1 || true
"$DOCKER" run -d --name "$CT" -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=jayreach \
  postgres:16-alpine >/dev/null || { echo "$T RUN_FAIL"; exit 4; }
fin() { "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1 || true; }
psql() { "$DOCKER" exec -i "$CT" psql -v ON_ERROR_STOP=1 -U postgres -d jayreach "$@"; }

ok=0
for i in $(seq 1 90); do
  if "$DOCKER" exec "$CT" psql -U postgres -d jayreach -tAc 'select 1' >/dev/null 2>&1; then
    ok=$((ok+1)); [ "$ok" -ge 2 ] && break
  else ok=0; fi
  sleep 1
done
[ "$ok" -ge 2 ] || { echo "$T PG_NOT_READY"; fin; exit 4; }

psql -c "create schema if not exists extensions; create extension if not exists pgcrypto with schema extensions; alter database jayreach set search_path = public, extensions;" >/dev/null \
  || { echo "$T EXTENSIONS_FAIL"; fin; exit 5; }
psql < "$DIR/test/pg-verify/auth-shim.sql" >/dev/null || { echo "$T SHIM_FAIL"; fin; exit 6; }
# Comme Supabase : toute table creee dans `public` est ouverte a anon et authenticated. Sans ca, les revoke de la
# migration ne prouveraient rien (le controle de fin passerait sur une base deja fermee).
psql -c "alter default privileges in schema public grant all on tables to anon, authenticated;" >/dev/null \
  || { echo "$T DEFPRIV_FAIL"; fin; exit 5; }
for m in "$DIR"/supabase/migrations/*.sql; do
  # Une transaction par migration, comme `supabase db push`.
  psql -1 < "$m" >/dev/null || { echo "$T MIGRATION_FAIL: $(basename "$m")"; fin; exit 7; }
done
# Droits tels que la migration les laisse, AVANT grants.sql (qui rouvre tout a authenticated pour les harnais).
PRIV="$(psql -tA <<'SQL'
select case when has_table_privilege('anon', 'public.accroches', 'select, insert, update, delete')
             or has_table_privilege('anon', 'public.ton_exemples', 'select, insert, update, delete') then 'FAIL anon garde un droit' else 'OK anon sans droit' end
union all select case when has_table_privilege('authenticated', 'public.accroches', 'insert')
             or has_table_privilege('authenticated', 'public.accroches', 'update')
             or has_table_privilege('authenticated', 'public.accroches', 'delete')
             or has_table_privilege('authenticated', 'public.accroches', 'truncate')
             or has_table_privilege('authenticated', 'public.ton_exemples', 'insert')
             or has_table_privilege('authenticated', 'public.ton_exemples', 'update')
             or has_table_privilege('authenticated', 'public.ton_exemples', 'delete')
             or has_table_privilege('authenticated', 'public.ton_exemples', 'truncate')
             or has_table_privilege('authenticated', 'public.ton_exemples', 'references')
             or has_table_privilege('authenticated', 'public.ton_exemples', 'trigger')
             then 'FAIL authenticated garde un droit non prevu' else 'OK authenticated : lecture seule sur accroches et ton_exemples, pas de troncature' end
union all select case when has_table_privilege('authenticated', 'public.accroches', 'select')
             and has_table_privilege('authenticated', 'public.ton_exemples', 'select')
             then 'OK authenticated garde ce que la RLS suppose' else 'FAIL authenticated a perdu un droit utile' end;
SQL
)"
echo "$PRIV" | sed "s/^/$T /"
if echo "$PRIV" | grep -q FAIL; then fin; echo "$T VERIFY_FAIL"; exit 1; fi
psql < "$DIR/test/pg-verify/grants.sql" >/dev/null || { echo "$T GRANTS_FAIL"; fin; exit 8; }

OUT="$(psql < "$DIR/test/pg-verify/accroches-rls.sql" 2>&1)"
RC=$?
echo "$OUT" | grep -E "NOTICE:  (OK|FAIL)|ERROR|FAIL" | sed 's/^psql:[^ ]* //'
fin
[ "$RC" -eq 0 ] && echo "$T VERIFY_OK" || echo "$T VERIFY_FAIL"
exit "$RC"
