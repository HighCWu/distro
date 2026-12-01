/* SPDX-License-Identifier: MIT */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

static uint64_t ts_to_ns(const struct timespec *ts) {
  return (uint64_t)ts->tv_sec * 1000000000ULL + (uint64_t)ts->tv_nsec;
}

static struct timespec ns_to_ts(uint64_t ns) {
  struct timespec ts;
  ts.tv_sec = (time_t)(ns / 1000000000ULL);
  ts.tv_nsec = (long)(ns % 1000000000ULL);
  return ts;
}

int main(void) {
  struct timespec t0;
  check_cond(clock_gettime(CLOCK_MONOTONIC, &t0) == 0,
             "clock_gettime initial");
  check_cond(t0.tv_nsec >= 0 && t0.tv_nsec < 1000000000L,
             "valid initial tv_nsec");

  struct timespec rel = {.tv_sec = 0, .tv_nsec = 5000000L};
  int rc = clock_nanosleep(CLOCK_MONOTONIC, 0, &rel, NULL);
  while (rc == EINTR) {
    rc = clock_nanosleep(CLOCK_MONOTONIC, 0, &rel, NULL);
  }
  check_cond(rc == 0, "clock_nanosleep relative 5ms");

  struct timespec t1;
  check_cond(clock_gettime(CLOCK_MONOTONIC, &t1) == 0,
             "clock_gettime after relative");
  check_cond(ts_to_ns(&t1) >= ts_to_ns(&t0) + 4000000ULL,
             "monotonic elapsed >= 4ms on relative sleep");

  uint64_t target_ns = ts_to_ns(&t1) + 5000000ULL;
  struct timespec abs_target = ns_to_ts(target_ns);
  rc = clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &abs_target, NULL);
  while (rc == EINTR) {
    rc = clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &abs_target, NULL);
  }
  check_cond(rc == 0, "clock_nanosleep TIMER_ABSTIME");

  struct timespec t2;
  check_cond(clock_gettime(CLOCK_MONOTONIC, &t2) == 0,
             "clock_gettime after abstime");
  check_cond(ts_to_ns(&t2) >= target_ns,
             "monotonic reached TIMER_ABSTIME target");

  struct timespec past = {.tv_sec = 0, .tv_nsec = 1};
  check_cond(clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &past, NULL) == 0,
             "past TIMER_ABSTIME returns immediately");

  struct timespec bad_ns = {.tv_sec = 0, .tv_nsec = 1000000000L};
  check_cond(clock_nanosleep(CLOCK_MONOTONIC, 0, &bad_ns, NULL) == EINVAL,
             "clock_nanosleep tv_nsec >= 1e9 returns EINVAL");

  struct timespec neg_sec = {.tv_sec = -1, .tv_nsec = 0};
  check_cond(clock_nanosleep(CLOCK_MONOTONIC, 0, &neg_sec, NULL) == EINVAL,
             "clock_nanosleep negative tv_sec returns EINVAL");

  printf("CLOCK_NANOSLEEP_ALL_OK\n");
  return 0;
}
