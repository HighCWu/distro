#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/mt-private-file-fork-runtime

echo "::vm-test::pass"
