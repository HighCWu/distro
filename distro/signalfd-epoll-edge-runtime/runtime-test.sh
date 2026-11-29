#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/signalfd-epoll-edge-runtime

echo "::vm-test::pass"
