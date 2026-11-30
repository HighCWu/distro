#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/memfd-seal-truncate-runtime

echo "::vm-test::pass"
