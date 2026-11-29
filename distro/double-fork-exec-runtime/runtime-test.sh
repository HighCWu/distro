#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/double-fork-exec-runtime

echo "::vm-test::pass"
