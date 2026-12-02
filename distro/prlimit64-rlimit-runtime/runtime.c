/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <unistd.h>

struct raw_rlimit64 {
  uint64_t rlim_cur;
  uint64_t rlim_max;
};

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

  struct raw_rlimit64 raw_cur = {0, 0};
  check_cond(syscall(SYS_prlimit64, 0, RLIMIT_NOFILE, NULL, &raw_cur) == 0,
             "SYS_prlimit64 read RLIMIT_NOFILE");
  check_cond(raw_cur.rlim_cur == (uint64_t)orig_nofile.rlim_cur &&
                 raw_cur.rlim_max == (uint64_t)orig_nofile.rlim_max,
             "SYS_prlimit64 matches getrlimit");

  struct rlimit orig_fsize;
  check_cond(getrlimit(RLIMIT_FSIZE, &orig_fsize) == 0,
             "getrlimit RLIMIT_FSIZE");

  struct raw_rlimit64 cap_fsize = {
      .rlim_cur = 1048576ULL,
      .rlim_max = (uint64_t)orig_fsize.rlim_max,
  };
  if (orig_fsize.rlim_max != RLIM_INFINITY &&
      cap_fsize.rlim_cur > cap_fsize.rlim_max) {
    cap_fsize.rlim_cur = cap_fsize.rlim_max;
  }
  struct raw_rlimit64 prev_fsize = {0, 0};
  check_cond(syscall(SYS_prlimit64, 0, RLIMIT_FSIZE, &cap_fsize,
                     &prev_fsize) == 0,
             "SYS_prlimit64 lower RLIMIT_FSIZE");
  check_cond(prev_fsize.rlim_cur == (uint64_t)orig_fsize.rlim_cur,
             "SYS_prlimit64 returned previous RLIMIT_FSIZE");

  struct rlimit check_fsize;
  check_cond(getrlimit(RLIMIT_FSIZE, &check_fsize) == 0 &&
                 (uint64_t)check_fsize.rlim_cur == cap_fsize.rlim_cur,
             "getrlimit sees lowered RLIMIT_FSIZE");

  check_cond(setrlimit(RLIMIT_FSIZE, &orig_fsize) == 0,
             "setrlimit restore RLIMIT_FSIZE");

  struct raw_rlimit64 bad_lim = {.rlim_cur = 8192, .rlim_max = 4096};
  errno = 0;
  check_cond(syscall(SYS_prlimit64, 0, RLIMIT_CORE, &bad_lim, NULL) == -1 &&
                 errno == EINVAL,
             "SYS_prlimit64 cur > max returns EINVAL");

  errno = 0;
  check_cond(syscall(SYS_prlimit64, 2147483647, RLIMIT_NOFILE, NULL,
                     &raw_cur) == -1 && errno == ESRCH,
             "SYS_prlimit64 missing pid returns ESRCH");

  printf("PRLIMIT64_RLIMIT_ALL_OK\n");
  return 0;
}
