#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/sparse-zero-seek-runtime

echo "::vm-test::pass"
