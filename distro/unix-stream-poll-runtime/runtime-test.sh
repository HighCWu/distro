#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/unix-stream-poll-runtime

echo "::vm-test::pass"
