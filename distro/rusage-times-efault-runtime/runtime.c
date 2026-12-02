/* SPDX-License-Identifier: MIT */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/times.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  struct rusage ru_self;
  check_cond(getrusage(RUSAGE_SELF, &ru_self) == 0, "getrusage RUSAGE_SELF");
  check_cond(ru_self.ru_utime.tv_sec >= 0 && ru_self.ru_utime.tv_usec >= 0,
             "RUSAGE_SELF utime >= 0");
  check_cond(ru_self.ru_stime.tv_sec >= 0 && ru_self.ru_stime.tv_usec >= 0,
             "RUSAGE_SELF stime >= 0");
  check_cond(ru_self.ru_maxrss >= 0, "RUSAGE_SELF maxrss >= 0");

  struct rusage ru_child;
  check_cond(getrusage(RUSAGE_CHILDREN, &ru_child) == 0,
             "getrusage RUSAGE_CHILDREN");
  check_cond(ru_child.ru_utime.tv_sec >= 0 && ru_child.ru_stime.tv_sec >= 0,
             "RUSAGE_CHILDREN times >= 0");

  struct tms t1, t2;
  clock_t c1 = times(&t1);
  check_cond(c1 != (clock_t)-1, "times initial");

  volatile uint64_t acc = 0;
  for (uint64_t i = 0; i < 1000000ULL; i++) {
    acc += (i ^ (acc >> 3));
  }
  (void)acc;

  clock_t c2 = times(&t2);
  check_cond(c2 != (clock_t)-1, "times after compute");
  check_cond((clock_t)(c2 - c1) >= 0, "times monotonic");
  check_cond(t2.tms_utime >= t1.tms_utime, "tms_utime monotonic");

  errno = 0;
  check_cond(getrusage(-999, &ru_self) == -1 && errno == EINVAL,
             "getrusage invalid who returns EINVAL");

  void *bad = mmap(NULL, 4096, PROT_NONE,
                   MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  check_cond(bad != MAP_FAILED, "mmap PROT_NONE");

  errno = 0;
  check_cond(getrusage(RUSAGE_SELF, (struct rusage *)bad) == -1 &&
                 errno == EFAULT,
             "getrusage PROT_NONE returns EFAULT");

  munmap(bad, 4096);
  printf("RUSAGE_TIMES_EFAULT_ALL_OK\n");
  return 0;
}
