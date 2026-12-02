#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/renameat2-linkat-runtime

echo "::vm-test::pass"
