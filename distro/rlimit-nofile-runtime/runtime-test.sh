#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/rlimit-nofile-runtime

echo "::vm-test::pass"
