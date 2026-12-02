#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/umask-fchmodat-runtime

echo "::vm-test::pass"
