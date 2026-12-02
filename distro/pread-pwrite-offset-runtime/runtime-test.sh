#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/pread-pwrite-offset-runtime

echo "::vm-test::pass"
