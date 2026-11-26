#!/usr/bin/env bash
set -euo pipefail

script_dir=$(cd "$(dirname "$0")" && pwd)
repo_dir=$(cd "$script_dir/../.." && pwd)
env_file=${DBCLIENT_TEST_ENV_FILE:-}

if [ "${1:-}" = "--" ]; then
  shift
fi

if [ -z "$env_file" ] && [ -n "${1:-}" ] && [ -f "$1" ] && [ ! -x "$1" ]; then
  env_file=$1
  shift
fi

if [ -n "$env_file" ]; then
  if [ ! -f "$env_file" ]; then
    echo "Test environment file not found: $env_file" >&2
    exit 2
  fi
  # The generated fixture settings are data. Only import fields used by the tests.
  fields=(MYSQL_PORT MARIADB_PORT POSTGRES_PORT MYSQL_CA POSTGRES_CA WRONG_POSTGRES_CA
          ROOT_PASSWORD WRITER_PASSWORD READONLY_PASSWORD MARKER_USER MARKER_PASSWORD)
  for field in "${fields[@]}"; do unset "DBCLIENT_TEST_$field"; done
  while IFS= read -r line || [ -n "$line" ]; do
    for field in "${fields[@]}"; do
      if [[ "$line" == DBCLIENT_TEST_"$field"=* ]]; then
        export "${line%$'\r'}"
        break
      fi
    done
  done < "$env_file"
  cd "$repo_dir"
  if [ "$#" -eq 0 ]; then
    set -- node --test src/drivers.test.ts
  fi
  exec "$@"
else
  if [ "$#" -eq 0 ]; then
    set -- node --test src/drivers.test.ts
  fi
  exec "$script_dir/start.sh" -- "$@"
fi
