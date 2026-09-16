#!/bin/sh
set -eu
umask 077

if ! getent passwd "$(id -u)" >/dev/null; then
  nss_dir=/tmp/memory-nss
  mkdir -p "$nss_dir"
  printf 'memory:x:%s:%s:Memory Service:/tmp:/usr/sbin/nologin\n' "$(id -u)" "$(id -g)" >"$nss_dir/passwd"
  printf 'memory:x:%s:\n' "$(id -g)" >"$nss_dir/group"
  NSS_WRAPPER_PASSWD="$nss_dir/passwd"
  NSS_WRAPPER_GROUP="$nss_dir/group"
  LD_PRELOAD="/usr/local/lib/libnss_wrapper.so${LD_PRELOAD:+:$LD_PRELOAD}"
  export NSS_WRAPPER_PASSWD NSS_WRAPPER_GROUP LD_PRELOAD
fi

kalip-init --mode 0600
exec node /app/dist/cli.js "$@"
