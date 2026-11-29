#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/pthread-mutex-cond-rwlock-runtime

echo "::vm-test::pass"
