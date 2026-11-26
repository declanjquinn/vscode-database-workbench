#!/usr/bin/env bash
set -euo pipefail

repo_dir=$(cd "$(dirname "$0")/../.." && pwd)
compose_file="$repo_dir/test/integration/compose.yml"
tls_dir=$(mktemp -d /tmp/dbclient-integration-tls.XXXXXX)
fixture_marker=$(openssl rand -hex 16)
project="dbclient-$fixture_marker"
fixture_user="dbm_${fixture_marker:0:24}"
fixture_password=$(openssl rand -hex 32)

cleanup_on_failure() {
  status=$?
  if [ "$status" -ne 0 ]; then
    docker compose --project-name "$project" --file "$compose_file" down -v --remove-orphans >/dev/null 2>&1 || true
    rm -rf "$tls_dir"
  fi
  exit "$status"
}
trap cleanup_on_failure EXIT

openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$tls_dir/ca.key" -out "$tls_dir/ca.crt" -days 2 \
  -subj '/CN=SQL Workbench integration CA' >/dev/null 2>&1
openssl req -x509 -newkey rsa:2048 -nodes \
  -keyout "$tls_dir/wrong-ca.key" -out "$tls_dir/wrong-ca.crt" -days 2 \
  -subj '/CN=Wrong SQL Workbench integration CA' >/dev/null 2>&1
openssl req -newkey rsa:2048 -nodes \
  -keyout "$tls_dir/server.key" -out "$tls_dir/server.csr" \
  -subj '/CN=localhost' >/dev/null 2>&1
cat >"$tls_dir/server.ext" <<'EOF'
subjectAltName = DNS:localhost, IP:127.0.0.1
extendedKeyUsage = serverAuth
EOF
openssl x509 -req -in "$tls_dir/server.csr" -CA "$tls_dir/ca.crt" -CAkey "$tls_dir/ca.key" \
  -CAcreateserial -out "$tls_dir/server.crt" -days 2 -sha256 -extfile "$tls_dir/server.ext" \
  >/dev/null 2>&1
chmod 600 "$tls_dir/server.key"

export DBCLIENT_TEST_TLS_DIR="$tls_dir"
docker compose --project-name "$project" --file "$compose_file" up -d --wait

# The marker credential is created only in this newly-created Compose project.
# Tests must authenticate with it before they can touch the shared seed rows;
# an old or operator-supplied environment file therefore fails closed.
docker compose --project-name "$project" --file "$compose_file" exec -T \
  -e MYSQL_PWD=dbclient-local-only-root mysql \
  mysql --protocol=TCP -h 127.0.0.1 -uroot shop \
  -e "CREATE USER '${fixture_user}'@'%' IDENTIFIED BY '${fixture_password}';"
docker compose --project-name "$project" --file "$compose_file" exec -T \
  -e MYSQL_PWD=dbclient-local-only-root mariadb \
  mariadb --protocol=TCP -h 127.0.0.1 -uroot shop \
  -e "CREATE USER '${fixture_user}'@'%' IDENTIFIED BY '${fixture_password}';"
docker compose --project-name "$project" --file "$compose_file" exec -T \
  -e PGPASSWORD=dbclient-local-only-root postgres \
  psql -h 127.0.0.1 -U postgres -d shop -v ON_ERROR_STOP=1 \
  -c "CREATE ROLE \"${fixture_user}\" LOGIN PASSWORD '${fixture_password}'; GRANT CONNECT ON DATABASE shop TO \"${fixture_user}\";"

mysql_port=$(docker compose --project-name "$project" --file "$compose_file" port mysql 3306 | awk -F: '{print $NF}')
mariadb_port=$(docker compose --project-name "$project" --file "$compose_file" port mariadb 3306 | awk -F: '{print $NF}')
postgres_port=$(docker compose --project-name "$project" --file "$compose_file" port postgres 5432 | awk -F: '{print $NF}')
env_file="$tls_dir/test.env"
{
  echo "DBCLIENT_TEST_COMPOSE_PROJECT=$project"
  printf 'DBCLIENT_TEST_COMPOSE_FILE=%q\n' "$compose_file"
  echo "DBCLIENT_TEST_TLS_DIR=$tls_dir"
  echo "DBCLIENT_TEST_MYSQL_PORT=$mysql_port"
  echo "DBCLIENT_TEST_MYSQL_CA=$tls_dir/ca.crt"
  echo "DBCLIENT_TEST_MARIADB_PORT=$mariadb_port"
  echo "DBCLIENT_TEST_POSTGRES_PORT=$postgres_port"
  echo "DBCLIENT_TEST_POSTGRES_CA=$tls_dir/ca.crt"
  echo "DBCLIENT_TEST_WRONG_POSTGRES_CA=$tls_dir/wrong-ca.crt"
  echo "DBCLIENT_TEST_ROOT_PASSWORD=dbclient-local-only-root"
  echo "DBCLIENT_TEST_WRITER_PASSWORD=dbclient-fixture-writer"
  echo "DBCLIENT_TEST_READONLY_PASSWORD=dbclient-fixture-readonly"
  echo "DBCLIENT_TEST_MARKER_USER=$fixture_user"
  echo "DBCLIENT_TEST_MARKER_PASSWORD=$fixture_password"
} >"$env_file"

echo "Disposable integration databases are ready."
echo "Compose project: $project"
echo "Environment: $env_file"
echo "Load it with: set -a; . $env_file; set +a"
printf 'Leave them running; teardown requires: DBCLIENT_TEST_TLS_DIR=%q docker compose --project-name %q --file %q down -v --remove-orphans && rm -rf -- %q\n' \
  "$tls_dir" "$project" "$compose_file" "$tls_dir"

if [ "${1:-}" = "--" ]; then
  shift
  if [ "$#" -eq 0 ]; then
    set -- node --test src/drivers.test.ts
  fi

  cleanup_owned() {
    status=$?
    if DBCLIENT_TEST_TLS_DIR="$tls_dir" docker compose --project-name "$project" \
      --file "$compose_file" down -v --remove-orphans; then
      rm -rf -- "$tls_dir"
    else
      echo "Could not remove disposable project $project. Its configuration is in $env_file." >&2
      status=1
    fi
    exit "$status"
  }
  trap cleanup_owned EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  set -a
  . "$env_file"
  set +a
  cd "$repo_dir"
  "$@"
else
  trap - EXIT
fi
