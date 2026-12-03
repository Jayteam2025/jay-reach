#!/usr/bin/env bash
# Lot taille d'entreprise, tache 5 : execution REELLE de la garde « le producteur attend la mesure de taille »
# (sqlPairesEligibles AVANT/APRES, parite avec le job de mesure, decompte de l'ecran) sur un vrai Postgres 16.
#
# Usage : bash test/pg-verify/taille-producteur.sh        (conteneur jetable)
#         KEEP=1 bash test/pg-verify/taille-producteur.sh (garde le conteneur)
set -uo pipefail
DOCKER="$(command -v docker || echo /usr/local/bin/docker)"
DIR="$(cd "$(dirname "$0")/../.." && pwd)"
CT=jr_taille_producteur
PORT=55473
EMPREINTE="$(cat "$DIR/test/pg-verify/auth-shim.sql" "$DIR"/supabase/migrations/*.sql "$DIR/test/pg-verify/grants.sql" | cksum | awk '{print $1"-"$2}')"

echo "[taille-producteur] démarrage de Docker…"
open -a Docker >/dev/null 2>&1 || true
for i in $(seq 1 120); do "$DOCKER" info >/dev/null 2>&1 && break; sleep 2; done
"$DOCKER" info >/dev/null 2>&1 || { echo "[taille-producteur] DAEMON_FAIL"; exit 3; }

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
    -p "$PORT":5432 postgres:16-alpine >/dev/null || { echo "[taille-producteur] RUN_FAIL"; exit 4; }
  ok=0
  for i in $(seq 1 90); do
    if "$DOCKER" exec "$CT" psql -U postgres -d jayreach -tAc 'select 1' >/dev/null 2>&1; then
      ok=$((ok+1)); [ "$ok" -ge 2 ] && break
    else ok=0; fi
    sleep 1
  done
  [ "$ok" -ge 2 ] || { echo "[taille-producteur] PG_NOT_READY"; "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1; exit 4; }

  psql() { "$DOCKER" exec -i "$CT" psql -v ON_ERROR_STOP=1 -U postgres -d jayreach "$@"; }
  # Même préalable que la plateforme Supabase (cf. manques-cle-transport.sh) :
  # pgcrypto vit dans `extensions` AVANT les migrations ; le shim ne pose que le schéma.
  psql -c "create schema if not exists extensions; create extension if not exists pgcrypto with schema extensions; alter database jayreach set search_path = public, extensions;" >/dev/null \
    || { echo "[taille-producteur] EXTENSIONS_FAIL"; "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1; exit 5; }
  echo "[taille-producteur] shim auth + migrations…"
  psql < "$DIR/test/pg-verify/auth-shim.sql" >/dev/null || { echo "[taille-producteur] SHIM_FAIL"; exit 6; }
  for m in "$DIR"/supabase/migrations/*.sql; do
    case "$(basename "$m")" in 20261005130[3-9]*) FLAGS=-1 ;; *) FLAGS= ;; esac
    psql $FLAGS < "$m" >/dev/null || { echo "[taille-producteur] MIGRATION_FAIL: $(basename "$m")"; "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1; exit 7; }
  done
  psql < "$DIR/test/pg-verify/grants.sql" >/dev/null || { echo "[taille-producteur] GRANTS_FAIL"; "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1; exit 8; }
  psql -c "create table jr_harnais_pret(empreinte text not null); insert into jr_harnais_pret values ('$EMPREINTE');" >/dev/null \
    || { echo "[taille-producteur] TEMOIN_FAIL"; "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1; exit 9; }
fi

echo "[taille-producteur] bundle (esbuild)…"
ESB="$DIR/apps/worker/node_modules/.bin/esbuild"
BASE_AVANT=ca534dc   # commit de main d ou part la branche, AVANT la garde de taille : reference de non-regression qui survit au squash
git -C "$DIR" show "$BASE_AVANT:v2/apps/worker/src/producer.ts"   | sed 's/^function sqlPairesEligibles/export function sqlPairesEligibles/' > "$DIR/apps/worker/src/_producer-avant.ts"   || { echo "[taille-producteur] AVANT_FAIL"; exit 10; }
echo "export { sqlPairesEligibles } from '../../apps/worker/src/_producer-avant.js';" > "$DIR/test/pg-verify/_avant-entree.ts"
"$ESB" "$DIR/test/pg-verify/taille-producteur-entree.ts" --bundle --platform=node --format=esm --packages=external   --alias:@jay-reach/core="$DIR/packages/core/src/index.ts"   --outfile="$DIR/apps/worker/_taille-producteur-bundle.mjs" >/dev/null 2>&1   || { echo "[taille-producteur] BUNDLE_FAIL"; exit 11; }
"$ESB" "$DIR/test/pg-verify/_avant-entree.ts" --bundle --platform=node --format=esm --packages=external   --alias:@jay-reach/core="$DIR/packages/core/src/index.ts"   --outfile="$DIR/apps/worker/_taille-producteur-avant.mjs" >/dev/null 2>&1   || { echo "[taille-producteur] BUNDLE_AVANT_FAIL"; exit 12; }
cp "$DIR/test/pg-verify/taille-producteur.mjs" "$DIR/apps/worker/_taille-producteur-runner.mjs"

echo "[taille-producteur] exécution…"
DATABASE_URL="postgresql://postgres:postgres@localhost:$PORT/jayreach" \
  node "$DIR/apps/worker/_taille-producteur-runner.mjs"
RC=$?

rm -f "$DIR/apps/worker/_taille-producteur-runner.mjs" "$DIR/apps/worker/_taille-producteur-bundle.mjs" "$DIR/apps/worker/_taille-producteur-avant.mjs" "$DIR/apps/worker/src/_producer-avant.ts" "$DIR/test/pg-verify/_avant-entree.ts"
[ -n "${KEEP:-}" ] || "$DOCKER" rm -f -v "$CT" >/dev/null 2>&1 || true
[ "$RC" -eq 0 ] && echo "[taille-producteur] VERIFY_OK" || echo "[taille-producteur] VERIFY_FAIL"
exit "$RC"
