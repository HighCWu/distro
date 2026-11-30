#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/link-unlink-rename-runtime

echo "::vm-test::pass"
