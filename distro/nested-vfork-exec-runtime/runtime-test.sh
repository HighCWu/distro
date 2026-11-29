#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/nested-vfork-exec-runtime

echo "::vm-test::pass"
