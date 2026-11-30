#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/openat-fchmod-stat-runtime

echo "::vm-test::pass"
