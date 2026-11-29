#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/clock-getres-priority-runtime

echo "::vm-test::pass"
