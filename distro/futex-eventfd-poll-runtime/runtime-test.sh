#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/futex-eventfd-poll-runtime

echo "::vm-test::pass"
