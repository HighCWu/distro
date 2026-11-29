#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/shm-cross-proc-ipc-runtime

echo "::vm-test::pass"
