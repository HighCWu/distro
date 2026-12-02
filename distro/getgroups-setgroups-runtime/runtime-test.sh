#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/getgroups-setgroups-runtime

echo "::vm-test::pass"
