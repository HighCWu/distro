/* SPDX-License-Identifier: MIT */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  errno = 0;
  int orig = getpriority(PRIO_PROCESS, 0);
  check_cond(!(orig == -1 && errno != 0), "getpriority PRIO_PROCESS 0");
  check_cond(orig >= -20 && orig <= 19, "initial nice in [-20, 19]");

  int target = (orig < 19) ? (orig + 1) : 19;
  check_cond(setpriority(PRIO_PROCESS, 0, target) == 0,
             "setpriority PRIO_PROCESS 0");

  errno = 0;
  int updated = getpriority(PRIO_PROCESS, 0);
  check_cond(!(updated == -1 && errno != 0), "getpriority after set");
  check_cond(updated == target, "nice value updated to target");

  errno = 0;
  check_cond(getpriority((id_t)0 - 1, 0) == -1 && errno == EINVAL,
             "getpriority invalid which returns EINVAL");
  errno = 0;
  check_cond(setpriority((id_t)0 - 1, 0, 0) == -1 && errno == EINVAL,
             "setpriority invalid which returns EINVAL");

  errno = 0;
  check_cond(getpriority(PRIO_PROCESS, 2147483647) == -1 && errno == ESRCH,
             "getpriority missing pid returns ESRCH");
  errno = 0;
  check_cond(setpriority(PRIO_PROCESS, 2147483647, 5) == -1 &&
                 errno == ESRCH,
             "setpriority missing pid returns ESRCH");

  printf("GETPRIORITY_SETPRIORITY_ALL_OK\n");
  return 0;
}
