#!/bin/sh
# Test double for the mariadb client: logs every call, answers a few statements.
echo "PWD=$MYSQL_PWD ARGS=$*" >> "$FAKE_DB_LOG"
case "$*" in
  *"SHOW DATABASES"*) printf 'information_schema\nmysql\nblog\nshop\n' ;;
  *"SELECT 1"*) echo 1 ;;
  *"-e SELECT"*) printf 'id\tname\n1\tada\n2\tlin\n' ;;
  *) cat >> "$FAKE_DB_LOG.stdin" 2>/dev/null || true ;;
esac
