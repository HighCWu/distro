/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  check_cond(sched_yield() == 0, "sched_yield");

  cpu_set_t orig;
  CPU_ZERO(&orig);
  check_cond(sched_getaffinity(0, sizeof(orig), &orig) == 0,
             "sched_getaffinity initial");
  int orig_count = CPU_COUNT(&orig);
  check_cond(orig_count >= 1, "at least 1 cpu in affinity mask");

  int first_cpu = -1;
  for (int i = 0; i < CPU_SETSIZE; i++) {
    if (CPU_ISSET(i, &orig)) {
      first_cpu = i;
      break;
    }
  }
  check_cond(first_cpu >= 0, "found first allowed cpu");

  cpu_set_t single;
  CPU_ZERO(&single);
  CPU_SET(first_cpu, &single);
  check_cond(sched_setaffinity(0, sizeof(single), &single) == 0,
             "sched_setaffinity single cpu");

  cpu_set_t cur;
  CPU_ZERO(&cur);
  check_cond(sched_getaffinity(0, sizeof(cur), &cur) == 0,
             "sched_getaffinity after set");
  check_cond(CPU_COUNT(&cur) == 1 && CPU_ISSET(first_cpu, &cur),
             "affinity restricted to first_cpu");

  check_cond(sched_setaffinity(0, sizeof(orig), &orig) == 0,
             "sched_setaffinity restore orig");
  CPU_ZERO(&cur);
  check_cond(sched_getaffinity(0, sizeof(cur), &cur) == 0 &&
                 CPU_COUNT(&cur) == orig_count,
             "affinity restored to orig_count");

  cpu_set_t empty;
  CPU_ZERO(&empty);
  errno = 0;
  check_cond(sched_setaffinity(0, sizeof(empty), &empty) == -1 &&
                 errno == EINVAL,
             "sched_setaffinity empty mask returns EINVAL");

  errno = 0;
  check_cond(sched_getaffinity(0, 0, &cur) == -1 && errno == EINVAL,
             "sched_getaffinity size 0 returns EINVAL");

  void *bad = mmap(NULL, 4096, PROT_NONE,
                   MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  check_cond(bad != MAP_FAILED, "mmap PROT_NONE");

  errno = 0;
  check_cond(sched_getaffinity(0, sizeof(cpu_set_t), (cpu_set_t *)bad) == -1 &&
                 errno == EFAULT,
             "sched_getaffinity PROT_NONE returns EFAULT");
  errno = 0;
  check_cond(sched_setaffinity(0, sizeof(cpu_set_t),
                               (const cpu_set_t *)bad) == -1 &&
                 errno == EFAULT,
             "sched_setaffinity PROT_NONE returns EFAULT");

  munmap(bad, 4096);
  printf("SCHED_YIELD_AFFINITY_ALL_OK\n");
  return 0;
}
