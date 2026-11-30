/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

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

static int64_t ts_to_ns(const struct timespec *ts) {
    return (int64_t)ts->tv_sec * 1000000000LL + (int64_t)ts->tv_nsec;
}

static struct timespec ns_add(const struct timespec *base, int64_t delta_ns) {
    int64_t total = ts_to_ns(base) + delta_ns;
    struct timespec out;
    out.tv_sec = (time_t)(total / 1000000000LL);
    out.tv_nsec = (long)(total % 1000000000LL);
    return out;
}

int main(void) {
    struct timespec t0;
    check_cond(clock_gettime(CLOCK_MONOTONIC, &t0) == 0, "clock_gettime t0");

    struct timespec rel = {0, 15L * 1000L * 1000L};
    struct timespec rem = {0, 0};
    int rc;
    do {
        rc = clock_nanosleep(CLOCK_MONOTONIC, 0, &rel, &rem);
        rel = rem;
    } while (rc == EINTR);
    check_cond(rc == 0, "relative clock_nanosleep");

    struct timespec t1;
    check_cond(clock_gettime(CLOCK_MONOTONIC, &t1) == 0, "clock_gettime t1");
    check_cond(ts_to_ns(&t1) - ts_to_ns(&t0) >= 10LL * 1000LL * 1000LL,
               "monotonic elapsed >= 10ms");

    struct timespec target = ns_add(&t1, 20LL * 1000LL * 1000LL);
    do {
        rc = clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &target, NULL);
    } while (rc == EINTR);
    check_cond(rc == 0, "TIMER_ABSTIME clock_nanosleep");

    struct timespec t2;
    check_cond(clock_gettime(CLOCK_MONOTONIC, &t2) == 0, "clock_gettime t2");
    check_cond(ts_to_ns(&t2) >= ts_to_ns(&target), "t2 >= abstime target");

    check_cond(clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &t0, NULL) == 0,
               "past TIMER_ABSTIME returns immediately");

    struct timespec bad_neg = {0, -1};
    check_cond(clock_nanosleep(CLOCK_MONOTONIC, 0, &bad_neg, NULL) == EINVAL,
               "negative tv_nsec returns EINVAL");

    struct timespec bad_over = {0, 1000000000L};
    check_cond(clock_nanosleep(CLOCK_MONOTONIC, 0, &bad_over, NULL) == EINVAL,
               "tv_nsec >= 1e9 returns EINVAL");

    struct timespec valid_req = {0, 1000};
    rc = clock_nanosleep(CLOCK_MONOTONIC, 0x1234, &valid_req, NULL);
    check_cond(rc == EINVAL || rc == 0, "flags check");

    rc = clock_nanosleep((clockid_t)-99, 0, &valid_req, NULL);
    check_cond(rc == EINVAL || rc == ENOTSUP, "invalid clockid returns EINVAL/ENOTSUP");

    printf("CLOCK_NANOSLEEP_ALL_OK\n");
    return 0;
}
