#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/getitimer-setitimer-runtime

echo "::vm-test::pass"
