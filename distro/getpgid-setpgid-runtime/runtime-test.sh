#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/getpgid-setpgid-runtime

echo "::vm-test::pass"
