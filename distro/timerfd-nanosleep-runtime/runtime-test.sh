#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/timerfd-nanosleep-runtime

echo "::vm-test::pass"
