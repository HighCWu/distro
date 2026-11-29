#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/timerfd-epoll-cancel-runtime

echo "::vm-test::pass"
