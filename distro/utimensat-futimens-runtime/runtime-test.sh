#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/utimensat-futimens-runtime

echo "::vm-test::pass"
