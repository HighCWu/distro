#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/timerfd-oneshot-runtime

echo "::vm-test::pass"
