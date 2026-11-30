#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/epoll-timer-pipe-stress-runtime

echo "::vm-test::pass"
