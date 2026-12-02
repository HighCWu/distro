#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/prlimit64-rlimit-runtime

echo "::vm-test::pass"
