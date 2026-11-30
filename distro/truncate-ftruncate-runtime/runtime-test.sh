#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/truncate-ftruncate-runtime

echo "::vm-test::pass"
