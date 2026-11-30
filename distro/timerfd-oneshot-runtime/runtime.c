/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/timerfd.h>
#include <time.h>
#include <unistd.h>

static void check_cond(int cond, const char *msg) {
    if (!cond) {
        fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
        exit(1);
    }
}

int main(void) {
    int tfd = timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK | TFD_CLOEXEC);
    check_cond(tfd >= 0, "timerfd_create");

    int fd_flags = fcntl(tfd, F_GETFD);
    check_cond(fd_flags >= 0 && (fd_flags & FD_CLOEXEC) != 0, "TFD_CLOEXEC set");
    int fl_flags = fcntl(tfd, F_GETFL);
    check_cond(fl_flags >= 0 && (fl_flags & O_NONBLOCK) != 0, "TFD_NONBLOCK set");

    struct itimerspec cur;
    check_cond(timerfd_gettime(tfd, &cur) == 0, "initial timerfd_gettime");
    check_cond(cur.it_value.tv_sec == 0 && cur.it_value.tv_nsec == 0, "initially disarmed");

    struct itimerspec arm;
    arm.it_interval.tv_sec = 0;
    arm.it_interval.tv_nsec = 0;
    arm.it_value.tv_sec = 0;
    arm.it_value.tv_nsec = 30L * 1000L * 1000L;
    check_cond(timerfd_settime(tfd, 0, &arm, NULL) == 0, "timerfd_settime 30ms oneshot");

    uint64_t exp = 0;
    errno = 0;
    ssize_t n = read(tfd, &exp, sizeof(exp));
    check_cond(n == -1 && errno == EAGAIN, "EAGAIN before expiration");

    check_cond(timerfd_gettime(tfd, &cur) == 0, "armed timerfd_gettime");
    check_cond(cur.it_value.tv_sec > 0 || cur.it_value.tv_nsec > 0, "remaining > 0");

    struct pollfd pfd;
    pfd.fd = tfd;
    pfd.events = POLLIN;
    pfd.revents = 0;
    int pr = poll(&pfd, 1, 2000);
    check_cond(pr == 1 && (pfd.revents & POLLIN) != 0, "poll POLLIN after expiration");

    n = read(tfd, &exp, sizeof(exp));
    check_cond(n == (ssize_t)sizeof(exp) && exp >= 1, "read uint64_t expiration count");

    check_cond(timerfd_gettime(tfd, &cur) == 0, "post-expiration timerfd_gettime");
    check_cond(cur.it_value.tv_sec == 0 && cur.it_value.tv_nsec == 0, "oneshot disarmed");

    errno = 0;
    n = read(tfd, &exp, sizeof(exp));
    check_cond(n == -1 && errno == EAGAIN, "EAGAIN after oneshot drain");

    close(tfd);
    printf("TIMERFD_ONESHOT_ALL_OK\n");
    return 0;
}
