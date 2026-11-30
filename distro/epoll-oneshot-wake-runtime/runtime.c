#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <time.h>
#include <unistd.h>

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "epoll-oneshot-wake-runtime: %s (errno=%d: %s)\n", what,
          errno, strerror(errno));
  exit(1);
}

static int epoll_wait_one(int epfd, struct epoll_event *out, int timeout_ms) {
  for (;;) {
    int n = epoll_wait(epfd, out, 1, timeout_ms);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    return n;
  }
}

static void *wake_thread(void *arg) {
  int efd = *(int *)arg;
  struct timespec delay = {.tv_sec = 0, .tv_nsec = 15000000L};
  nanosleep(&delay, NULL);
  uint64_t five = 5U;
  require(write(efd, &five, sizeof(five)) == (ssize_t)sizeof(five),
          "thread write 5");
  return NULL;
}

int main(void) {
  int epfd = epoll_create1(EPOLL_CLOEXEC);
  require(epfd >= 0, "epoll_create1");
  require((fcntl(epfd, F_GETFD) & FD_CLOEXEC) != 0, "epfd cloexec");

  int efd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
  require(efd >= 0, "eventfd");
  require((fcntl(efd, F_GETFD) & FD_CLOEXEC) != 0, "efd cloexec");
  require((fcntl(efd, F_GETFL) & O_NONBLOCK) != 0, "efd nonblock");

  struct epoll_event ev = {
      .events = EPOLLIN | EPOLLONESHOT,
      .data = {.u64 = 0xA111U},
  };
  require(epoll_ctl(epfd, EPOLL_CTL_ADD, efd, &ev) == 0, "epoll_ctl ADD");

  struct epoll_event out;
  require(epoll_wait_one(epfd, &out, 0) == 0, "epoll_wait initial == 0");

  uint64_t one = 1U;
  require(write(efd, &one, sizeof(one)) == (ssize_t)sizeof(one), "write 1");
  require(epoll_wait_one(epfd, &out, 1000) == 1 && out.data.u64 == 0xA111U &&
              (out.events & EPOLLIN) != 0,
          "first EPOLLONESHOT wakeup");

  require(write(efd, &one, sizeof(one)) == (ssize_t)sizeof(one),
          "write 1 while disarmed");
  require(epoll_wait_one(epfd, &out, 0) == 0,
          "EPOLLONESHOT stays disarmed before EPOLL_CTL_MOD");

  ev.data.u64 = 0xA222U;
  require(epoll_ctl(epfd, EPOLL_CTL_MOD, efd, &ev) == 0,
          "epoll_ctl MOD re-arm 1");
  require(epoll_wait_one(epfd, &out, 1000) == 1 && out.data.u64 == 0xA222U,
          "re-armed wakeup sees pending eventfd");

  uint64_t val = 0;
  require(read(efd, &val, sizeof(val)) == (ssize_t)sizeof(val) && val == 2U,
          "eventfd read == 2");
  require(read(efd, &val, sizeof(val)) == -1 && errno == EAGAIN,
          "eventfd drained EAGAIN");

  ev.data.u64 = 0xA333U;
  require(epoll_ctl(epfd, EPOLL_CTL_MOD, efd, &ev) == 0,
          "epoll_ctl MOD re-arm 2");

  pthread_t th;
  require(pthread_create(&th, NULL, wake_thread, &efd) == 0,
          "pthread_create waker");
  require(epoll_wait_one(epfd, &out, 2000) == 1 && out.data.u64 == 0xA333U &&
              (out.events & EPOLLIN) != 0,
          "pthread EPOLLONESHOT wakeup");
  require(epoll_wait_one(epfd, &out, 0) == 0,
          "EPOLLONESHOT disarmed again after pthread wake");

  val = 0;
  require(read(efd, &val, sizeof(val)) == (ssize_t)sizeof(val) && val == 5U,
          "eventfd read == 5");
  require(pthread_join(th, NULL) == 0, "pthread_join waker");

  require(epoll_ctl(epfd, EPOLL_CTL_DEL, efd, NULL) == 0, "epoll_ctl DEL");
  require(close(epfd) == 0 && close(efd) == 0, "close epfd/efd");

  printf("EPOLL_ONESHOT_WAKE_ALL_OK\n");
  return 0;
}
