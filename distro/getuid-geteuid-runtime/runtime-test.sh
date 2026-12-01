#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/getuid-geteuid-runtime

echo "::vm-test::pass"
