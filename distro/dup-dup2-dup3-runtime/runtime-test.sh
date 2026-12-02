#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/dup-dup2-dup3-runtime

echo "::vm-test::pass"
