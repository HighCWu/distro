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

  uid_t ruid = (uid_t)-1, euid2 = (uid_t)-1, suid = (uid_t)-1;
  check_cond(getresuid(&ruid, &euid2, &suid) == 0, "getresuid");
  check_cond(ruid == uid && euid2 == euid && suid != (uid_t)-1,
             "getresuid matches getuid/geteuid");

  gid_t rgid = (gid_t)-1, egid2 = (gid_t)-1, sgid = (gid_t)-1;
  check_cond(getresgid(&rgid, &egid2, &sgid) == 0, "getresgid");
  check_cond(rgid == gid && egid2 == egid && sgid != (gid_t)-1,
             "getresgid matches getgid/getegid");

  void *bad = mmap(NULL, 4096, PROT_NONE,
                   MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  check_cond(bad != MAP_FAILED, "mmap PROT_NONE");

  errno = 0;
  check_cond(getresuid((uid_t *)bad, &euid2, &suid) == -1 && errno == EFAULT,
             "getresuid PROT_NONE returns EFAULT");
  errno = 0;
  check_cond(getresgid(&rgid, &egid2, (gid_t *)bad) == -1 && errno == EFAULT,
             "getresgid PROT_NONE returns EFAULT");

  munmap(bad, 4096);
  printf("GETUID_GETRESUID_ALL_OK\n");
  return 0;
}
