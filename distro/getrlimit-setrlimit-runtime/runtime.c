/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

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
  struct rlimit orig_nofile;
  check_cond(getrlimit(RLIMIT_NOFILE, &orig_nofile) == 0,
             "getrlimit RLIMIT_NOFILE");
  check_cond(orig_nofile.rlim_cur > 3 &&
                 orig_nofile.rlim_cur <= orig_nofile.rlim_max,
             "valid initial RLIMIT_NOFILE");

  struct rlimit lowered = orig_nofile;
  lowered.rlim_cur = orig_nofile.rlim_cur - 1;
  check_cond(setrlimit(RLIMIT_NOFILE, &lowered) == 0,
             "setrlimit lower RLIMIT_NOFILE");

  struct rlimit check_nofile;
  check_cond(getrlimit(RLIMIT_NOFILE, &check_nofile) == 0,
             "getrlimit after lower");
  check_cond(check_nofile.rlim_cur == lowered.rlim_cur &&
                 check_nofile.rlim_max == orig_nofile.rlim_max,
             "RLIMIT_NOFILE soft limit lowered");

  check_cond(setrlimit(RLIMIT_NOFILE, &orig_nofile) == 0,
             "restore RLIMIT_NOFILE");
  check_cond(getrlimit(RLIMIT_NOFILE, &check_nofile) == 0 &&
                 check_nofile.rlim_cur == orig_nofile.rlim_cur,
             "RLIMIT_NOFILE restored");

  struct rlimit orig_core;
  check_cond(getrlimit(RLIMIT_CORE, &orig_core) == 0, "getrlimit RLIMIT_CORE");
  check_cond(orig_core.rlim_cur <= orig_core.rlim_max,
             "valid initial RLIMIT_CORE");

  struct rlimit zero_core = {.rlim_cur = 0, .rlim_max = orig_core.rlim_max};
  check_cond(setrlimit(RLIMIT_CORE, &zero_core) == 0,
             "setrlimit RLIMIT_CORE 0");

  struct rlimit cur_core;
  check_cond(prlimit(0, RLIMIT_CORE, NULL, &cur_core) == 0 &&
                 cur_core.rlim_cur == 0 &&
                 cur_core.rlim_max == orig_core.rlim_max,
             "prlimit read RLIMIT_CORE == 0");

  struct rlimit prev_core;
  check_cond(prlimit(0, RLIMIT_CORE, &orig_core, &prev_core) == 0 &&
                 prev_core.rlim_cur == 0,
             "prlimit restore RLIMIT_CORE");
  check_cond(getrlimit(RLIMIT_CORE, &cur_core) == 0 &&
                 cur_core.rlim_cur == orig_core.rlim_cur,
             "RLIMIT_CORE restored");

  if (orig_nofile.rlim_max != RLIM_INFINITY) {
    struct rlimit bad = {
        .rlim_cur = orig_nofile.rlim_max + 1,
        .rlim_max = orig_nofile.rlim_max,
    };
    errno = 0;
    check_cond(setrlimit(RLIMIT_NOFILE, &bad) == -1 && errno == EINVAL,
               "setrlimit cur > max returns EINVAL");
    errno = 0;
    check_cond(prlimit(0, RLIMIT_NOFILE, &bad, NULL) == -1 && errno == EINVAL,
               "prlimit cur > max returns EINVAL");
  }

  struct rlimit bad_core = {.rlim_cur = 4096, .rlim_max = 1024};
  errno = 0;
  check_cond(setrlimit(RLIMIT_CORE, &bad_core) == -1 && errno == EINVAL,
             "setrlimit RLIMIT_CORE cur > max returns EINVAL");

  printf("GETRLIMIT_SETRLIMIT_ALL_OK\n");
  return 0;
}
