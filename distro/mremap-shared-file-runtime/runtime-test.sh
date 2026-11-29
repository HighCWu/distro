#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/mremap-shared-file-runtime

echo "::vm-test::pass"
