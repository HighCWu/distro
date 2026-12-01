/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <unistd.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  uid_t uid = getuid();
  uid_t euid = geteuid();
  gid_t gid = getgid();
  gid_t egid = getegid();
  check_cond(uid != (uid_t)-1 && euid != (uid_t)-1, "valid uid/euid");
  check_cond(gid != (gid_t)-1 && egid != (gid_t)-1, "valid gid/egid");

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
  }

  errno = 0;
  volatile int neg_size = -1;
  gid_t dummy[1] = {0};
  check_cond(getgroups(neg_size, dummy) == -1 && errno == EINVAL,
             "getgroups(-1, ...) returns EINVAL");

  if (n > 1) {
    errno = 0;
    check_cond(getgroups(1, list) == -1 && errno == EINVAL,
               "getgroups(1, ...) with n > 1 returns EINVAL");
  }

  if (n > 0) {
    void *bad = mmap(NULL, 4096, PROT_NONE,
                     MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    check_cond(bad != MAP_FAILED, "mmap PROT_NONE");
    errno = 0;
    check_cond(getgroups(n, (gid_t *)bad) == -1 && errno == EFAULT,
               "getgroups with PROT_NONE buffer returns EFAULT");
    munmap(bad, 4096);
  }

  free(list);
  printf("GETGROUPS_UID_ALL_OK\n");
  return 0;
}
