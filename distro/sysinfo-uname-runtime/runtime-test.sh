#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/sysinfo-uname-runtime

echo "::vm-test::pass"
