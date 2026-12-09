#!/usr/bin/env bash
# Run the driver suite once per pinned MySQL/MariaDB pair; compose.yml's own images (MySQL 8.4, MariaDB 11.8) are `npm run test:db`.
# Each pair gets fresh fixtures from run.sh. Extra arguments are passed to run.sh, e.g. `-- node --test src/drivers.test.ts`.
set -uo pipefail
script_dir=$(cd "$(dirname "$0")" && pwd)
# MySQL 8.0.46 + MariaDB 10.11.20; MySQL 5.7.44 + MariaDB 10.6.28; MySQL 26.10.0 (latest) + MariaDB 11.4.14.
pairs=(
  'mysql:8.0@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b mariadb:10.11@sha256:aed943ea1f5904cc600bc1459fb25fe09b1a4cf76b6c1ef9a65af57a8b9f1738'
  'mysql:5.7@sha256:4bc6bc963e6d8443453676cae56536f4b8156d78bae03c0145cbe47c2aad73bb mariadb:10.6@sha256:75079c0fb96894284d00d035bc4bef94234814f6f6c28b79877bc69d3285d760'
  'mysql:latest@sha256:9092489f49fb59c4ba6c1425c6a59f71f864f24bf4339a5a26b718adc7a8b343 mariadb:11.4@sha256:221c31c85c2243416cd7067326bc803694243bcf1d1edd3e655bee3e3124a476'
)
failed=()
for pair in "${pairs[@]}"; do
  read -r mysql mariadb <<<"$pair"
  echo "== $mysql + $mariadb"
  # An existing environment file would skip the fixtures, and with them the image override.
  if ! env -u DBCLIENT_TEST_ENV_FILE DBCLIENT_TEST_MYSQL_IMAGE="$mysql" DBCLIENT_TEST_MARIADB_IMAGE="$mariadb" \
    "$script_dir/run.sh" "$@"; then
    failed+=("$mysql + $mariadb")
  fi
done
if [ "${#failed[@]}" -gt 0 ]; then
  printf 'Failed: %s\n' "${failed[@]}" >&2
  exit 1
fi
