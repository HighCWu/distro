#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/fchmodat-fchownat-runtime

echo "::vm-test::pass"
