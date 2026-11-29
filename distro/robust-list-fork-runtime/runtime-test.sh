#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/robust-list-fork-runtime

echo "::vm-test::pass"
