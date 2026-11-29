#!/bin/sh
set -eu

export PATH=/bin:/sbin:/usr/bin:/usr/sbin

/bin/inotify-poll-fs-events-runtime

echo "::vm-test::pass"
