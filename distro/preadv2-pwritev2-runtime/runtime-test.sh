#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/preadv2-pwritev2-runtime

echo "::vm-test::pass"
