#define _GNU_SOURCE
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/timerfd.h>
#include <time.h>
#include <unistd.h>

static int fail_errno(const char *msg) {
  fprintf(stderr, "FAIL: %s: %s (errno=%d)\n", msg, strerror(errno), errno);
  return 1;
}

static int64_t ts_diff_ns(const struct timespec *a, const struct timespec *b) {
  return (int64_t)(b->tv_sec - a->tv_sec) * 1000000000LL +
         (int64_t)(b->tv_nsec - a->tv_nsec);
}

static int test_timerfd(void) {
  int tfd, epfd, rc;
  uint64_t exp = 0;
  struct itimerspec its, cur, zero_its;
  struct epoll_event ev, out_ev;

  tfd = timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK | TFD_CLOEXEC);
  if (tfd < 0)
    return fail_errno("timerfd_create");

  errno = 0;
  if (read(tfd, &exp, sizeof(exp)) != -1 ||
      (errno != EAGAIN && errno != EWOULDBLOCK)) {
    fprintf(stderr, "FAIL: empty timerfd read errno=%d\n", errno);
    return 1;
  }

  epfd = epoll_create1(EPOLL_CLOEXEC);
  if (epfd < 0)
    return fail_errno("epoll_create1");

  memset(&ev, 0, sizeof(ev));
  ev.events = EPOLLIN;
  ev.data.fd = tfd;
  if (epoll_ctl(epfd, EPOLL_CTL_ADD, tfd, &ev) != 0)
    return fail_errno("epoll_ctl(ADD tfd)");

  memset(&its, 0, sizeof(its));
  its.it_value.tv_nsec = 8000000L;
  if (timerfd_settime(tfd, 0, &its, NULL) != 0)
    return fail_errno("timerfd_settime(arm)");

  memset(&cur, 0, sizeof(cur));
  if (timerfd_gettime(tfd, &cur) != 0)
    return fail_errno("timerfd_gettime(armed)");
  if (cur.it_value.tv_sec < 0 || cur.it_value.tv_nsec < 0) {
    fprintf(stderr, "FAIL: negative remaining time\n");
    return 1;
  }

  do {
    rc = epoll_wait(epfd, &out_ev, 1, 500);
  } while (rc == -1 && errno == EINTR);
  if (rc != 1 || out_ev.data.fd != tfd || (out_ev.events & EPOLLIN) == 0) {
    fprintf(stderr, "FAIL: epoll_wait(tfd) rc=%d events=0x%x (errno=%d)\n",
            rc, out_ev.events, errno);
    return 1;
  }

  if (read(tfd, &exp, sizeof(exp)) != (ssize_t)sizeof(exp) || exp < 1) {
    fprintf(stderr, "FAIL: read(tfd) exp=%llu\n", (unsigned long long)exp);
    return 1;
  }

  memset(&zero_its, 0, sizeof(zero_its));
  if (timerfd_settime(tfd, 0, &zero_its, NULL) != 0)
    return fail_errno("timerfd_settime(disarm)");
  if (timerfd_gettime(tfd, &cur) != 0)
    return fail_errno("timerfd_gettime(disarmed)");
  if (cur.it_value.tv_sec != 0 || cur.it_value.tv_nsec != 0) {
    fprintf(stderr, "FAIL: disarmed timerfd still non-zero\n");
    return 1;
  }

  errno = 0;
  if (timerfd_create((clockid_t)-99, 0) != -1 || errno != EINVAL) {
    fprintf(stderr, "FAIL: timerfd_create(-99) expected EINVAL, errno=%d\n",
            errno);
    return 1;
  }
  errno = 0;
  if (timerfd_create(CLOCK_MONOTONIC, ~0) != -1 || errno != EINVAL) {
    fprintf(stderr, "FAIL: timerfd_create(bad flags) errno=%d\n", errno);
    return 1;
  }

  if (close(epfd) != 0 || close(tfd) != 0)
    return fail_errno("close(timerfd/epfd)");

  printf("timerfd: ok (exp=%llu)\n", (unsigned long long)exp);
  return 0;
}

static int test_clock_nanosleep(void) {
  struct timespec rel, rem, t1, t2, abs_req, after;
  int64_t rel_ns;
  int rc;

  if (clock_gettime(CLOCK_MONOTONIC, &t1) != 0)
    return fail_errno("clock_gettime(t1)");

  rel.tv_sec = 0;
  rel.tv_nsec = 5000000L;
  while ((rc = clock_nanosleep(CLOCK_MONOTONIC, 0, &rel, &rem)) == EINTR)
    rel = rem;
  if (rc != 0) {
    errno = rc;
    return fail_errno("clock_nanosleep(relative)");
  }

  if (clock_gettime(CLOCK_MONOTONIC, &t2) != 0)
    return fail_errno("clock_gettime(t2)");
  rel_ns = ts_diff_ns(&t1, &t2);
  if (rel_ns < 1000000LL) {
    fprintf(stderr, "FAIL: relative sleep elapsed=%lldns\n",
            (long long)rel_ns);
    return 1;
  }

  abs_req = t2;
  abs_req.tv_nsec += 5000000L;
  if (abs_req.tv_nsec >= 1000000000L) {
    abs_req.tv_sec += 1;
    abs_req.tv_nsec -= 1000000000L;
  }
  while ((rc = clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &abs_req,
                               NULL)) == EINTR)
    ;
  if (rc != 0) {
    errno = rc;
    return fail_errno("clock_nanosleep(TIMER_ABSTIME)");
  }

  if (clock_gettime(CLOCK_MONOTONIC, &after) != 0)
    return fail_errno("clock_gettime(after)");
  if (ts_diff_ns(&abs_req, &after) < 0) {
    fprintf(stderr, "FAIL: TIMER_ABSTIME woke up before target\n");
    return 1;
  }

  printf("clock_nanosleep: ok (rel=%lldns)\n", (long long)rel_ns);
  return 0;
}

int main(void) {
  if (test_timerfd() != 0)
    return 1;
  if (test_clock_nanosleep() != 0)
    return 1;
  printf("timerfd-nanosleep-runtime: PASS\n");
  return 0;
}
