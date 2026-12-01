#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/flock-lockf-runtime

echo "::vm-test::pass"
