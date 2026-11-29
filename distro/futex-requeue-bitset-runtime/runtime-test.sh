#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/futex-requeue-bitset-runtime

echo "::vm-test::pass"
