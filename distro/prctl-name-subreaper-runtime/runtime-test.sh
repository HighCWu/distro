#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/prctl-name-subreaper-runtime

echo "::vm-test::pass"
