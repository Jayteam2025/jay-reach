#!/usr/bin/env bash
# Lot 4b, tâche 2 : preuve, sur un vrai Postgres 16, que la base accepte un envoi
# exécuté par le serveur (méthode, origine de la trace, pause d'envoi).
#
# Usage : bash test/pg-verify/linkedin-envoi.sh        (conteneur jetable)
#         KEEP=1 bash test/pg-verify/linkedin-envoi.sh (garde le conteneur)
set -uo pipefail
DOCKER="$(command -v docker || echo /usr/local/bin/docker)"
DIR="$(cd "$(dirname "$0")/../.." && pwd)"
CT=jr_envoi_linkedin
PORT="${PORT:-55461}"
EMPREINTE="$(cat "$DIR/test/pg-verify/auth-shim.sql" "$DIR"/supabase/migrations/*.sql "$DIR/test/pg-verify/grants.sql" | cksum | awk '{print $1"-"$2}')"

echo "[linkedin-envoi] démarrage de Docker…"
open -a Docker >/dev/null 2>&1 || true
for i in $(seq 1 120); do "$DOCKER" info >/dev/null 2>&1 && break; sleep 2; done
"$DOCKER" info >/dev/null 2>&1 || { echo "[linkedin-envoi] DAEMON_FAIL"; exit 3; }

# Un conteneur qui porte le bon nom ne prouve rien : une execution interrompue
# laisse une base vide, et un conteneur garde par KEEP=1 survit a l'ajout d'une
# migration. On ne le reutilise que s'il porte l'empreinte des migrations du jour.
harnais_pret() {
  "$DOCKER" ps --format '{{.Names}}' | grep -q "^$CT$" || return 1
  [ "$("$DOCKER" exec "$CT" psql -U postgres -d jayreach -tAc \
      'select empreinte from jr_harnais_pret' 2>/dev/null | tr -d '[:space:]')" = "$EMPREINTE" ]
}
if ! harnais_pret; then
  "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1 || true
  "$DOCKER" run -d --name "$CT" -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=jayreach \
    -p "$PORT":5432 postgres:16-alpine >/dev/null || { echo "[linkedin-envoi] RUN_FAIL"; exit 4; }
  ok=0
  for i in $(seq 1 90); do
    if "$DOCKER" exec "$CT" psql -U postgres -d jayreach -tAc 'select 1' >/dev/null 2>&1; then
      ok=$((ok+1)); [ "$ok" -ge 2 ] && break
    else ok=0; fi
    sleep 1
  done
  [ "$ok" -ge 2 ] || { echo "[linkedin-envoi] PG_NOT_READY"; "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1; exit 4; }

  psql() { "$DOCKER" exec -i "$CT" psql -v ON_ERROR_STOP=1 -U postgres -d jayreach "$@"; }
  # Même préalable que la plateforme Supabase (cf. manques-cle-transport.sh) :
  # pgcrypto vit dans `extensions` AVANT les migrations ; le shim ne pose que le schéma.
  psql -c "create schema if not exists extensions; create extension if not exists pgcrypto with schema extensions; alter database jayreach set search_path = public, extensions;" >/dev/null \
    || { echo "[linkedin-envoi] EXTENSIONS_FAIL"; "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1; exit 5; }
  echo "[linkedin-envoi] shim auth + migrations…"
  psql < "$DIR/test/pg-verify/auth-shim.sql" >/dev/null || { echo "[linkedin-envoi] SHIM_FAIL"; "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1; exit 6; }
  for m in "$DIR"/supabase/migrations/*.sql; do
    # Les migrations de cette tâche tournent chacune dans UNE transaction, comme
    # `supabase db push` : c'est ce qui rendrait une valeur d'enum inutilisable
    # dans le même fichier.
    case "$(basename "$m")" in 20261005130[3-9]*) FLAGS=-1 ;; *) FLAGS= ;; esac
    # Lignes PRÉEXISTANTES : posées juste avant la migration de l'envoi, comme celles
    # de la base de production au moment du `db push`. La migration doit se poser
    # dessus sans erreur, et le .mjs relit ces lignes intactes.
    if [ "$(basename "$m")" = "20261007110000_linkedin_envoi.sql" ]; then
      psql >/dev/null <<'SQL' || { echo "[linkedin-envoi] PREEXISTANT_FAIL"; "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1; exit 10; }
        with o as (insert into organizations (name, slug) values ('Préexistant', 'preexistant') returning id),
        s as (insert into sources (organization_id, provider_id, name) select id, 'linkedin_post_engagers', 'S' from o returning id),
        r as (insert into source_runs (source_id) select id from s returning id),
        t as (insert into linkedin_requetes (organization_id, source_run_id) select o.id, r.id from o, r returning id)
        insert into linkedin_action_queue (organization_id, linkedin_url, kind, method, status, sent_at)
          select id, 'https://www.linkedin.com/in/preexistant', 'invite', 'extension_auto', 'sent', now() from o;
SQL
    fi
    psql $FLAGS < "$m" >/dev/null || { echo "[linkedin-envoi] MIGRATION_FAIL: $(basename "$m")"; "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1; exit 7; }
  done
  psql < "$DIR/test/pg-verify/grants.sql" >/dev/null || { echo "[linkedin-envoi] GRANTS_FAIL"; "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1; exit 8; }
  psql -c "create table jr_harnais_pret(empreinte text not null); insert into jr_harnais_pret values ('$EMPREINTE');" >/dev/null \
    || { echo "[linkedin-envoi] TEMOIN_FAIL"; "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1; exit 9; }
fi

echo "[linkedin-envoi] bundle (esbuild)…"
"$DIR/apps/worker/node_modules/.bin/esbuild" "$DIR/test/pg-verify/linkedin-envoi-entree.ts" --bundle --platform=node --format=esm --packages=external \
  --alias:@jay-reach/core="$DIR/packages/core/src/index.ts" \
  --outfile="$DIR/apps/worker/_linkedin-envoi-bundle.mjs" >/dev/null 2>&1 \
  || { echo "[linkedin-envoi] BUNDLE_FAIL"; exit 11; }
cp "$DIR/test/pg-verify/linkedin-envoi.mjs" "$DIR/apps/worker/_linkedin-envoi-runner.mjs"

echo "[linkedin-envoi] exécution…"
DATABASE_URL="postgresql://postgres:postgres@localhost:$PORT/jayreach" \
  node "$DIR/apps/worker/_linkedin-envoi-runner.mjs"
RC=$?

rm -f "$DIR/apps/worker/_linkedin-envoi-runner.mjs" "$DIR/apps/worker/_linkedin-envoi-bundle.mjs"
[ -n "${KEEP:-}" ] || "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1 || true
[ "$RC" -eq 0 ] && echo "[linkedin-envoi] VERIFY_OK" || echo "[linkedin-envoi] VERIFY_FAIL"
exit "$RC"
