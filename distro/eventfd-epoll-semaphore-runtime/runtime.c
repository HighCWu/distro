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
  fprintf(stderr, "eventfd-epoll-semaphore-runtime: %s (errno=%d: %s)\n", what,
          errno, strerror(errno));
  exit(1);
}

static void *sem_producer(void *arg) {
  int efd = *(int *)arg;
  struct timespec delay = {.tv_sec = 0, .tv_nsec = 15000000L};
  nanosleep(&delay, NULL);
  uint64_t two = 2U;
  require(write(efd, &two, sizeof(two)) == (ssize_t)sizeof(two),
          "producer write 2");
  return NULL;
}

int main(void) {
  int efd = eventfd(0, EFD_SEMAPHORE | EFD_NONBLOCK);
  require(efd >= 0, "eventfd EFD_SEMAPHORE | EFD_NONBLOCK");
  require((fcntl(efd, F_GETFL) & O_NONBLOCK) != 0, "efd nonblock");

  uint64_t tok = 0;
  require(read(efd, &tok, sizeof(tok)) == -1 && errno == EAGAIN,
          "initial read EAGAIN");

  int epfd = epoll_create1(EPOLL_CLOEXEC);
  require(epfd >= 0, "epoll_create1");
  struct epoll_event ev = {.events = EPOLLIN, .data = {.u64 = 0x5E5AU}};
  require(epoll_ctl(epfd, EPOLL_CTL_ADD, efd, &ev) == 0, "epoll_ctl ADD");

  struct epoll_event out;
  require(epoll_wait(epfd, &out, 1, 0) == 0, "epoll_wait empty == 0");

  uint64_t four = 4U;
  require(write(efd, &four, sizeof(four)) == (ssize_t)sizeof(four),
          "write 4 tokens");

  for (int i = 0; i < 4; i++) {
    int n = epoll_wait(epfd, &out, 1, 1000);
    require(n == 1 && (out.events & EPOLLIN) != 0, "epoll_wait token ready");
    require(out.data.u64 == 0x5E5AU, "epoll data tag");
    tok = 0;
    require(read(efd, &tok, sizeof(tok)) == (ssize_t)sizeof(tok) && tok == 1U,
            "semaphore read == 1");
  }

  require(read(efd, &tok, sizeof(tok)) == -1 && errno == EAGAIN,
          "drained EAGAIN");
  require(epoll_wait(epfd, &out, 1, 0) == 0, "epoll_wait drained == 0");

  pthread_t th;
  require(pthread_create(&th, NULL, sem_producer, &efd) == 0,
          "pthread_create producer");
  for (int i = 0; i < 2; i++) {
    int n;
    for (;;) {
      n = epoll_wait(epfd, &out, 1, 2000);
      if (n < 0 && errno == EINTR) {
        continue;
      }
      break;
    }
    require(n == 1 && (out.events & EPOLLIN) != 0, "epoll_wait thread token");
    tok = 0;
    require(read(efd, &tok, sizeof(tok)) == (ssize_t)sizeof(tok) && tok == 1U,
            "thread semaphore read == 1");
  }
  require(read(efd, &tok, sizeof(tok)) == -1 && errno == EAGAIN,
          "thread drained EAGAIN");
  require(pthread_join(th, NULL) == 0, "pthread_join producer");

  require(epoll_ctl(epfd, EPOLL_CTL_DEL, efd, NULL) == 0, "epoll_ctl DEL");
  require(close(epfd) == 0 && close(efd) == 0, "close epfd/efd");

  printf("EVENTFD_EPOLL_SEMAPHORE_ALL_OK\n");
  return 0;
}
