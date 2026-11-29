#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/popen-subshell-pipe-runtime

echo "::vm-test::pass"
