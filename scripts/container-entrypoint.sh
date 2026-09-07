#!/bin/sh
set -eu
umask 077
kalip-init --mode 0600
exec node /app/dist/cli.js "$@"
