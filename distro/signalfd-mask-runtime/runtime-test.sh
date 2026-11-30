#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/signalfd-mask-runtime

echo "::vm-test::pass"
