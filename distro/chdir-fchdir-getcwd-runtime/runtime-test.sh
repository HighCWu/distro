#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/chdir-fchdir-getcwd-runtime

echo "::vm-test::pass"
