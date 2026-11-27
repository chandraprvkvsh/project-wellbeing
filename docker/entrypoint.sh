#!/bin/sh
# No downloads, model pulls or background seed ingestion.
set -eu
for d in uploads knowledge context config exports backups logs; do
  mkdir -p "/app/data/$d"
done
if [ ! -w /app/data/logs ]; then
  echo 'Project Wellbeing: /app/data must be writable by the app user.' >&2
  exit 1
fi
node_modules/.bin/tsx scripts/bootstrap.ts
exec node_modules/.bin/next start -H 0.0.0.0 -p 3000
