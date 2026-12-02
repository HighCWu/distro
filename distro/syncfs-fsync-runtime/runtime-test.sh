#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/syncfs-fsync-runtime

echo "::vm-test::pass"
