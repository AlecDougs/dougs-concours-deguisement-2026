#!/usr/bin/env bash
# Applique la migration sur une base Postgres VIERGE puis joue les tests RPC.
#   DATABASE_CONNECTION_STRING=postgresql://postgres:postgres@localhost:5432/postgres bash scripts/test-sql.sh
# Ne pas pointer vers la prod : le shim crée des rôles et la base doit être jetable.
set -euo pipefail
DB="${DATABASE_CONNECTION_STRING:?DATABASE_CONNECTION_STRING manquant}"
cd "$(dirname "$0")/.."
psql "$DB" -v ON_ERROR_STOP=1 -q -f supabase/tests/00_local_shim.sql
for f in supabase/migrations/*.sql; do
  echo "→ $f"
  psql "$DB" -v ON_ERROR_STOP=1 -q -f "$f"
done
# Deuxième passage : la migration doit être idempotente
for f in supabase/migrations/*.sql; do psql "$DB" -v ON_ERROR_STOP=1 -q -f "$f" 2>/dev/null; done
psql "$DB" -v ON_ERROR_STOP=1 -f supabase/tests/rpc.test.sql 2>&1 | sed 's/^psql:[^ ]* NOTICE:  //'
exit "${PIPESTATUS[0]}"
