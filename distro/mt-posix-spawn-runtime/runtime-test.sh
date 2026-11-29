#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/mt-posix-spawn-runtime

echo "::vm-test::pass"
