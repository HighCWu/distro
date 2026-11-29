#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/timerfd.h>
#include <time.h>
#include <unistd.h>

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "timerfd-epoll-cancel-runtime: %s (errno=%d: %s)\n", what,
          errno, strerror(errno));
  exit(1);
}

static int epoll_wait_in(int epfd, int timeout_ms) {
  for (;;) {
    struct epoll_event ev;
    int n = epoll_wait(epfd, &ev, 1, timeout_ms);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    return n;
  }
}

int main(void) {
  int tfd = timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK | TFD_CLOEXEC);
  require(tfd >= 0, "timerfd_create");
  require((fcntl(tfd, F_GETFD) & FD_CLOEXEC) != 0, "tfd cloexec");
  require((fcntl(tfd, F_GETFL) & O_NONBLOCK) != 0, "tfd nonblock");

  uint64_t exp = 0;
  require(read(tfd, &exp, sizeof(exp)) == -1 && errno == EAGAIN,
          "tfd initial EAGAIN");

  int epfd = epoll_create1(EPOLL_CLOEXEC);
  require(epfd >= 0, "epoll_create1");
  struct epoll_event ev = {.events = EPOLLIN, .data = {.u64 = 1U}};
  require(epoll_ctl(epfd, EPOLL_CTL_ADD, tfd, &ev) == 0, "epoll_ctl ADD");
  require(epoll_wait_in(epfd, 0) == 0, "epoll_wait disarmed == 0");

  struct itimerspec long_arm = {
      .it_interval = {.tv_sec = 0, .tv_nsec = 0},
      .it_value = {.tv_sec = 2, .tv_nsec = 0},
  };
  require(timerfd_settime(tfd, 0, &long_arm, NULL) == 0,
          "timerfd_settime long arm");

  struct itimerspec cur;
  require(timerfd_gettime(tfd, &cur) == 0, "timerfd_gettime long arm");
  require(cur.it_value.tv_sec > 0 || cur.it_value.tv_nsec > 0,
          "long arm remaining > 0");
  require(cur.it_interval.tv_sec == 0 && cur.it_interval.tv_nsec == 0,
          "long arm interval == 0");

  struct itimerspec oneshot = {
      .it_interval = {.tv_sec = 0, .tv_nsec = 0},
      .it_value = {.tv_sec = 0, .tv_nsec = 15000000L},
  };
  struct itimerspec prev;
  require(timerfd_settime(tfd, 0, &oneshot, &prev) == 0,
          "timerfd_settime oneshot");
  require(prev.it_value.tv_sec > 0 || prev.it_value.tv_nsec > 0,
          "old_value remaining > 0");

  require(epoll_wait_in(epfd, 2000) == 1, "epoll_wait oneshot");
  exp = 0;
  require(read(tfd, &exp, sizeof(exp)) == (ssize_t)sizeof(exp) && exp >= 1U,
          "read oneshot expirations");
  require(read(tfd, &exp, sizeof(exp)) == -1 && errno == EAGAIN,
          "oneshot drained EAGAIN");
  require(timerfd_gettime(tfd, &cur) == 0, "timerfd_gettime after oneshot");
  require(cur.it_value.tv_sec == 0 && cur.it_value.tv_nsec == 0,
          "oneshot disarmed after expiry");

  struct itimerspec periodic = {
      .it_interval = {.tv_sec = 0, .tv_nsec = 10000000L},
      .it_value = {.tv_sec = 0, .tv_nsec = 10000000L},
  };
  require(timerfd_settime(tfd, 0, &periodic, NULL) == 0,
          "timerfd_settime periodic");
  require(timerfd_gettime(tfd, &cur) == 0, "timerfd_gettime periodic");
  require(cur.it_interval.tv_nsec == 10000000L, "periodic interval 10ms");

  uint64_t total_ticks = 0;
  for (int i = 0; i < 2; i++) {
    require(epoll_wait_in(epfd, 2000) == 1, "epoll_wait periodic");
    exp = 0;
    require(read(tfd, &exp, sizeof(exp)) == (ssize_t)sizeof(exp) && exp >= 1U,
            "read periodic expirations");
    total_ticks += exp;
  }
  require(total_ticks >= 2U, "periodic ticks >= 2");

  struct itimerspec disarm = {
      .it_interval = {.tv_sec = 0, .tv_nsec = 0},
      .it_value = {.tv_sec = 0, .tv_nsec = 0},
  };
  require(timerfd_settime(tfd, 0, &disarm, NULL) == 0, "timerfd_settime disarm");
  ssize_t drain = read(tfd, &exp, sizeof(exp));
  require(drain == (ssize_t)sizeof(exp) || (drain == -1 && errno == EAGAIN),
          "drain after disarm");
  require(timerfd_gettime(tfd, &cur) == 0, "timerfd_gettime disarmed");
  require(cur.it_value.tv_sec == 0 && cur.it_value.tv_nsec == 0 &&
              cur.it_interval.tv_sec == 0 && cur.it_interval.tv_nsec == 0,
          "timerfd fully disarmed");
  require(epoll_wait_in(epfd, 30) == 0, "epoll_wait silent after disarm");

  require(epoll_ctl(epfd, EPOLL_CTL_DEL, tfd, NULL) == 0, "epoll_ctl DEL");
  require(close(epfd) == 0 && close(tfd) == 0, "close epfd/tfd");

  printf("TIMERFD_EPOLL_CANCEL_ALL_OK\n");
  return 0;
}
