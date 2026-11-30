#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/eventfd.h>
#include <time.h>
#include <unistd.h>

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "eventfd-semaphore-runtime: %s (errno=%d: %s)\n", what, errno,
          strerror(errno));
  exit(1);
}

static int poll_in(int fd, int timeout_ms) {
  struct pollfd pfd = {.fd = fd, .events = POLLIN, .revents = 0};
  for (;;) {
    int rc = poll(&pfd, 1, timeout_ms);
    if (rc < 0 && errno == EINTR) {
      continue;
    }
    if (rc == 1) {
      require((pfd.revents & POLLIN) != 0, "poll revents has POLLIN");
    }
    return rc;
  }
}

static void *producer_thread(void *arg) {
  int efd = *(int *)arg;
  struct timespec delay = {.tv_sec = 0, .tv_nsec = 15000000L};
  nanosleep(&delay, NULL);
  uint64_t two = 2U;
  require(write(efd, &two, sizeof(two)) == (ssize_t)sizeof(two),
          "producer write 2");
  return NULL;
}

int main(void) {
  int efd = eventfd(0, EFD_SEMAPHORE | EFD_NONBLOCK | EFD_CLOEXEC);
  require(efd >= 0, "eventfd create");
  require((fcntl(efd, F_GETFD) & FD_CLOEXEC) != 0, "efd cloexec");
  require((fcntl(efd, F_GETFL) & O_NONBLOCK) != 0, "efd nonblock");

  uint64_t val = 0;
  require(read(efd, &val, sizeof(val)) == -1 && errno == EAGAIN,
          "initial read EAGAIN");
  require(poll_in(efd, 0) == 0, "initial poll == 0");

  uint64_t three = 3U;
  require(write(efd, &three, sizeof(three)) == (ssize_t)sizeof(three),
          "write 3");
  require(poll_in(efd, 0) == 1, "poll == 1 after write 3");

  for (int i = 0; i < 3; i++) {
    val = 0;
    require(read(efd, &val, sizeof(val)) == (ssize_t)sizeof(val) && val == 1U,
            "semaphore read == 1");
  }
  require(read(efd, &val, sizeof(val)) == -1 && errno == EAGAIN,
          "4th read returns EAGAIN");
  require(poll_in(efd, 0) == 0, "poll == 0 after drain");

  pthread_t th;
  require(pthread_create(&th, NULL, producer_thread, &efd) == 0,
          "pthread_create producer");
  require(poll_in(efd, 2000) == 1, "poll wakes on pthread write");

  for (int i = 0; i < 2; i++) {
    val = 0;
    require(read(efd, &val, sizeof(val)) == (ssize_t)sizeof(val) && val == 1U,
            "pthread semaphore read == 1");
  }
  require(read(efd, &val, sizeof(val)) == -1 && errno == EAGAIN,
          "pthread drained EAGAIN");
  require(pthread_join(th, NULL) == 0, "pthread_join producer");

  require(close(efd) == 0, "close efd");
  printf("EVENTFD_SEMAPHORE_ALL_OK\n");
  return 0;
}
