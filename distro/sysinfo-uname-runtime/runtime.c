/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/sysinfo.h>
#include <sys/utsname.h>
#include <unistd.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  struct utsname u;
  memset(&u, 0, sizeof(u));
  check_cond(uname(&u) == 0, "uname");
  check_cond(strcmp(u.sysname, "Linux") == 0, "sysname == Linux");
  check_cond(u.release[0] != '\0' && u.machine[0] != '\0',
             "non-empty release and machine");

  struct sysinfo si;
  memset(&si, 0, sizeof(si));
  check_cond(sysinfo(&si) == 0, "sysinfo");
  check_cond(si.uptime >= 0, "uptime >= 0");
  check_cond(si.totalram > 0 && si.mem_unit >= 1, "totalram > 0");
  check_cond(si.procs >= 1, "procs >= 1");

  char host[256];
  memset(host, 0, sizeof(host));
  check_cond(gethostname(host, sizeof(host)) == 0, "gethostname");
  check_cond(strlen(host) < sizeof(host), "hostname NUL-terminated");
  if (u.nodename[0] != '\0') {
    check_cond(strcmp(host, u.nodename) == 0,
               "gethostname matches uname nodename");
  }

  void *bad = mmap(NULL, 4096, PROT_NONE,
                   MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  check_cond(bad != MAP_FAILED, "mmap PROT_NONE");

  errno = 0;
  check_cond(uname((struct utsname *)bad) == -1 && errno == EFAULT,
             "uname PROT_NONE returns EFAULT");

  errno = 0;
  check_cond(sysinfo((struct sysinfo *)bad) == -1 && errno == EFAULT,
             "sysinfo PROT_NONE returns EFAULT");

  if (strlen(host) > 0) {
    char tiny[1];
    errno = 0;
    check_cond(gethostname(tiny, sizeof(tiny)) == -1 && errno == ENAMETOOLONG,
               "gethostname tiny buf returns ENAMETOOLONG");
  }

  munmap(bad, 4096);
  printf("SYSINFO_UNAME_ALL_OK\n");
  return 0;
}
