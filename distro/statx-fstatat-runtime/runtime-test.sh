#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/statx-fstatat-runtime

echo "::vm-test::pass"
