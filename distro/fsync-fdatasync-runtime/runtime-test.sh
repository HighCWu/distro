#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/fsync-fdatasync-runtime

echo "::vm-test::pass"
