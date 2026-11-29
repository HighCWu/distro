#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/flock-fcntl-lock-rlimit-runtime

echo "::vm-test::pass"
