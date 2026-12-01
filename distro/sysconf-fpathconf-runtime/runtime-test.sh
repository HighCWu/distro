#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/sysconf-fpathconf-runtime

echo "::vm-test::pass"
