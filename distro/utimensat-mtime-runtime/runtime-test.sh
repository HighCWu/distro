#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/utimensat-mtime-runtime

echo "::vm-test::pass"
