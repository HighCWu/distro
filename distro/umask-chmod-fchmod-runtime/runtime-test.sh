#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/umask-chmod-fchmod-runtime

echo "::vm-test::pass"
