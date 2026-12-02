#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/getgid-getegid-runtime

echo "::vm-test::pass"
