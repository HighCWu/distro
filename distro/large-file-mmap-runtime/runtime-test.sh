#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/large-file-mmap-runtime

echo "::vm-test::pass"
