/* SPDX-License-Identifier: MIT */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  gid_t gid = getgid();
  gid_t egid = getegid();
  check_cond(gid != (gid_t)-1 && egid != (gid_t)-1, "valid gid/egid");
  check_cond(getgid() == gid && getegid() == egid,
             "repeated getgid/getegid stable");

  int n = getgroups(0, NULL);
  check_cond(n >= 0, "getgroups(0, NULL) >= 0");

  gid_t *list = NULL;
  if (n > 0) {
    list = calloc((size_t)n, sizeof(gid_t));
    check_cond(list != NULL, "calloc groups");
    int got = getgroups(n, list);
    check_cond(got == n, "getgroups(n, list) == n");
    for (int i = 0; i < got; i++) {
      check_cond(list[i] != (gid_t)-1, "valid supplementary gid");
    }
    if (n > 1) {
      errno = 0;
      check_cond(getgroups(1, list) == -1 && errno == EINVAL,
                 "getgroups(1, ...) with n > 1 returns EINVAL");
    }
  }

  errno = 0;
  volatile int neg_size = -1;
  gid_t dummy[1] = {0};
  check_cond(getgroups(neg_size, dummy) == -1 && errno == EINVAL,
             "getgroups(-1, ...) returns EINVAL");

  free(list);
  printf("GETGID_GETEGID_ALL_OK\n");
  return 0;
}
