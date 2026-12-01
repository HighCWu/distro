/* SPDX-License-Identifier: MIT */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#ifndef __wasm__
#include <sys/wait.h>
#endif

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  pid_t self = getpid();
  pid_t pg = getpgid(0);
  pid_t pgrp = getpgrp();
  pid_t sid = getsid(0);

  check_cond(self > 0, "getpid > 0");
  check_cond(pg > 0, "getpgid(0) > 0");
  check_cond(pg == pgrp, "getpgid(0) == getpgrp()");
  check_cond(getpgid(self) == pg, "getpgid(self) == getpgid(0)");
  check_cond(sid > 0, "getsid(0) > 0");
  check_cond(getsid(self) == sid, "getsid(self) == getsid(0)");

#ifndef __wasm__
  pid_t child = fork();
  check_cond(child >= 0, "fork");
  if (child == 0) {
    if (setpgid(0, 0) != 0) {
      _exit(2);
    }
    pid_t cpid = getpid();
    if (getpgid(0) != cpid || getpgrp() != cpid || getsid(0) != sid) {
      _exit(3);
    }
    _exit(0);
  }
  int status = 0;
  check_cond(waitpid(child, &status, 0) == child, "waitpid");
  check_cond(WIFEXITED(status) && WEXITSTATUS(status) == 0,
             "forked child setpgid(0, 0) succeeded");
#endif

  errno = 0;
  check_cond(getpgid(2147483647) == -1 && errno == ESRCH,
             "getpgid missing pid returns ESRCH");
  errno = 0;
  check_cond(getsid(2147483647) == -1 && errno == ESRCH,
             "getsid missing pid returns ESRCH");
  errno = 0;
  check_cond(setpgid(2147483647, 0) == -1 && errno == ESRCH,
             "setpgid missing pid returns ESRCH");
  errno = 0;
  check_cond(setpgid(0, -1) == -1 && errno == EINVAL,
             "setpgid negative pgid returns EINVAL");

  printf("GETPGID_SETPGID_ALL_OK\n");
  return 0;
}
