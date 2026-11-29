#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/memfd-unix-scm-rights-epoll-runtime

echo "::vm-test::pass"
