#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/eventfd-epoll-ipc-runtime

echo "::vm-test::pass"
