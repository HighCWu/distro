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
  fprintf(stderr, "eventfd-epoll-runtime: %s (errno=%d: %s)\n", what, errno,
          strerror(errno));
  exit(1);
}

static void *writer_thread(void *arg) {
  int efd = *(int *)arg;
  struct timespec delay = {.tv_sec = 0, .tv_nsec = 15000000L};
  nanosleep(&delay, NULL);
  uint64_t one = 1;
  require(write(efd, &one, sizeof(one)) == (ssize_t)sizeof(one),
          "thread write eventfd");
  return NULL;
}

int main(void) {
  int efd = eventfd(0, EFD_NONBLOCK | EFD_SEMAPHORE | EFD_CLOEXEC);
  require(efd >= 0, "eventfd2 create");
  require((fcntl(efd, F_GETFD) & FD_CLOEXEC) != 0, "efd cloexec");
  require((fcntl(efd, F_GETFL) & O_NONBLOCK) != 0, "efd nonblock");

  uint64_t val = 0;
  require(read(efd, &val, sizeof(val)) == -1 && errno == EAGAIN,
          "efd initial EAGAIN");

  int epfd = epoll_create1(EPOLL_CLOEXEC);
  require(epfd >= 0, "epoll_create1");
  require((fcntl(epfd, F_GETFD) & FD_CLOEXEC) != 0, "epfd cloexec");

  struct epoll_event ev = {
      .events = EPOLLIN | EPOLLET,
      .data = {.u64 = 0xCAFEU},
  };
  require(epoll_ctl(epfd, EPOLL_CTL_ADD, efd, &ev) == 0, "epoll_ctl ADD");

  struct epoll_event out;
  require(epoll_wait(epfd, &out, 1, 0) == 0, "epoll_wait empty");

  uint64_t three = 3;
  require(write(efd, &three, sizeof(three)) == (ssize_t)sizeof(three),
          "write 3 to semaphore eventfd");

  int n = epoll_wait(epfd, &out, 1, 1000);
  require(n == 1, "epoll_wait EPOLLET edge 1");
  require((out.events & EPOLLIN) != 0, "EPOLLIN set");
  require(out.data.u64 == 0xCAFEU, "epoll data tag");

  require(read(efd, &val, sizeof(val)) == (ssize_t)sizeof(val) && val == 1,
          "semaphore read 1");
  require(epoll_wait(epfd, &out, 1, 0) == 0,
          "EPOLLET does not re-trigger without new edge");
  require(read(efd, &val, sizeof(val)) == (ssize_t)sizeof(val) && val == 1,
          "semaphore read 2");
  require(read(efd, &val, sizeof(val)) == (ssize_t)sizeof(val) && val == 1,
          "semaphore read 3");
  require(read(efd, &val, sizeof(val)) == -1 && errno == EAGAIN,
          "semaphore drained EAGAIN");

  pthread_t th;
  require(pthread_create(&th, NULL, writer_thread, &efd) == 0,
          "pthread_create writer");
  for (;;) {
    n = epoll_wait(epfd, &out, 1, 2000);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    break;
  }
  require(n == 1 && (out.events & EPOLLIN) != 0, "epoll_wait thread wakeup");
  require(read(efd, &val, sizeof(val)) == (ssize_t)sizeof(val) && val == 1,
          "read thread token");
  require(read(efd, &val, sizeof(val)) == -1 && errno == EAGAIN,
          "efd drained after thread");
  require(pthread_join(th, NULL) == 0, "pthread_join writer");

  require(epoll_ctl(epfd, EPOLL_CTL_DEL, efd, NULL) == 0, "epoll_ctl DEL");
  require(close(epfd) == 0, "close epfd");
  require(close(efd) == 0, "close efd");

  printf("EVENTFD_EPOLL_ALL_OK\n");
  return 0;
}
