#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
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
  fprintf(stderr, "epoll-timer-pipe-stress-runtime: %s (errno=%d: %s)\n", what,
          errno, strerror(errno));
  exit(1);
}

static int pwait_one(int epfd, struct epoll_event *ev, int timeout_ms,
                     const sigset_t *sigmask) {
  for (;;) {
    int n = epoll_pwait(epfd, ev, 1, timeout_ms, sigmask);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    return n;
  }
}

int main(void) {
  int epfd = epoll_create1(EPOLL_CLOEXEC);
  require(epfd >= 0, "epoll_create1");
  require((fcntl(epfd, F_GETFD) & FD_CLOEXEC) != 0, "epfd cloexec");

  int pfd[2] = {-1, -1};
  require(pipe2(pfd, O_NONBLOCK | O_CLOEXEC) == 0, "pipe2");
  require((fcntl(pfd[0], F_GETFD) & FD_CLOEXEC) != 0, "pfd[0] cloexec");
  require((fcntl(pfd[0], F_GETFL) & O_NONBLOCK) != 0, "pfd[0] nonblock");

  int tfd = timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK | TFD_CLOEXEC);
  require(tfd >= 0, "timerfd_create");
  require((fcntl(tfd, F_GETFD) & FD_CLOEXEC) != 0, "tfd cloexec");
  require((fcntl(tfd, F_GETFL) & O_NONBLOCK) != 0, "tfd nonblock");

  struct epoll_event ev_pipe = {.events = EPOLLIN | EPOLLET, .data = {.u64 = 1U}};
  struct epoll_event ev_tfd = {
      .events = EPOLLIN | EPOLLET | EPOLLONESHOT,
      .data = {.u64 = 2U},
  };
  require(epoll_ctl(epfd, EPOLL_CTL_ADD, pfd[0], &ev_pipe) == 0,
          "epoll add pipe");
  require(epoll_ctl(epfd, EPOLL_CTL_ADD, tfd, &ev_tfd) == 0,
          "epoll add timerfd");

  sigset_t pwait_mask;
  require(sigemptyset(&pwait_mask) == 0, "sigemptyset");
  require(sigaddset(&pwait_mask, SIGUSR1) == 0, "sigaddset SIGUSR1");

  uint8_t burst[2048];
  uint8_t recv_buf[2048];
  for (int iter = 0; iter < 8; iter++) {
    memset(burst, (uint8_t)(0x30 + iter), sizeof(burst));
    require(write(pfd[1], burst, sizeof(burst)) == (ssize_t)sizeof(burst),
            "pipe2 write burst");

    struct epoll_event out;
    int n = pwait_one(epfd, &out, 2000, &pwait_mask);
    require(n == 1 && out.data.u64 == 1U && (out.events & EPOLLIN) != 0,
            "epoll_pwait pipe edge");

    require(read(pfd[0], recv_buf, 512) == 512, "partial pipe read 512");
    require(pwait_one(epfd, &out, 0, &pwait_mask) == 0,
            "EPOLLET does not re-trigger before drain");

    size_t off = 512;
    while (off < sizeof(recv_buf)) {
      ssize_t r = read(pfd[0], recv_buf + off, sizeof(recv_buf) - off);
      require(r > 0, "drain pipe read");
      off += (size_t)r;
    }
    require(memcmp(recv_buf, burst, sizeof(burst)) == 0, "pipe burst match");
    uint8_t extra = 0;
    require(read(pfd[0], &extra, 1) == -1 && errno == EAGAIN,
            "pipe drained EAGAIN");

    require(epoll_ctl(epfd, EPOLL_CTL_MOD, tfd, &ev_tfd) == 0,
            "epoll_ctl MOD before arm");
    struct itimerspec arm = {
        .it_interval = {.tv_sec = 0, .tv_nsec = 0},
        .it_value = {.tv_sec = 0, .tv_nsec = 3000000L},
    };
    require(timerfd_settime(tfd, 0, &arm, NULL) == 0, "timerfd_settime");
    n = pwait_one(epfd, &out, 2000, &pwait_mask);
    require(n == 1 && out.data.u64 == 2U && (out.events & EPOLLIN) != 0,
            "epoll_pwait timerfd oneshot");

    uint64_t exp = 0;
    require(read(tfd, &exp, sizeof(exp)) == (ssize_t)sizeof(exp) && exp >= 1U,
            "timerfd read expirations");
    require(read(tfd, &exp, sizeof(exp)) == -1 && errno == EAGAIN,
            "timerfd drained EAGAIN");

    struct itimerspec quick = {
        .it_interval = {.tv_sec = 0, .tv_nsec = 0},
        .it_value = {.tv_sec = 0, .tv_nsec = 1000000L},
    };
    require(timerfd_settime(tfd, 0, &quick, NULL) == 0, "timerfd quick arm");
    struct timespec wait_ts = {.tv_sec = 0, .tv_nsec = 3000000L};
    nanosleep(&wait_ts, NULL);
    require(pwait_one(epfd, &out, 0, &pwait_mask) == 0,
            "EPOLLONESHOT disarmed until EPOLL_CTL_MOD");

    require(epoll_ctl(epfd, EPOLL_CTL_MOD, tfd, &ev_tfd) == 0,
            "epoll_ctl MOD re-arm");
    n = pwait_one(epfd, &out, 2000, &pwait_mask);
    require(n == 1 && out.data.u64 == 2U, "re-armed timerfd fires");
    require(read(tfd, &exp, sizeof(exp)) == (ssize_t)sizeof(exp) && exp >= 1U,
            "timerfd read after re-arm");
  }

  require(epoll_ctl(epfd, EPOLL_CTL_DEL, pfd[0], NULL) == 0, "epoll del pipe");
  require(epoll_ctl(epfd, EPOLL_CTL_DEL, tfd, NULL) == 0, "epoll del timerfd");
  require(close(epfd) == 0 && close(tfd) == 0, "close epfd/tfd");
  require(close(pfd[0]) == 0 && close(pfd[1]) == 0, "close pipe2");

  printf("EPOLL_TIMER_PIPE_STRESS_ALL_OK\n");
  return 0;
}
