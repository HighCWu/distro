#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <time.h>
#include <unistd.h>

static int fail_errno(const char *msg) {
  fprintf(stderr, "FAIL: %s: %s (errno=%d)\n", msg, strerror(errno), errno);
  return 1;
}

static int test_summation_and_semaphore(void) {
  int efd_sum, efd_sem;
  uint64_t v = 0, a = 3, b = 5;

  efd_sum = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
  if (efd_sum < 0)
    return fail_errno("eventfd(sum)");

  errno = 0;
  if (read(efd_sum, &v, sizeof(v)) != -1 ||
      (errno != EAGAIN && errno != EWOULDBLOCK)) {
    fprintf(stderr, "FAIL: empty sum read errno=%d\n", errno);
    return 1;
  }

  if (write(efd_sum, &a, sizeof(a)) != (ssize_t)sizeof(a) ||
      write(efd_sum, &b, sizeof(b)) != (ssize_t)sizeof(b))
    return fail_errno("write(sum)");

  if (read(efd_sum, &v, sizeof(v)) != (ssize_t)sizeof(v) || v != 8) {
    fprintf(stderr, "FAIL: sum read=%llu, expected 8\n",
            (unsigned long long)v);
    return 1;
  }

  errno = 0;
  if (read(efd_sum, &v, sizeof(v)) != -1 ||
      (errno != EAGAIN && errno != EWOULDBLOCK)) {
    fprintf(stderr, "FAIL: drained sum read errno=%d\n", errno);
    return 1;
  }

  efd_sem = eventfd(0, EFD_SEMAPHORE | EFD_NONBLOCK | EFD_CLOEXEC);
  if (efd_sem < 0)
    return fail_errno("eventfd(sem)");

  if (write(efd_sem, &a, sizeof(a)) != (ssize_t)sizeof(a))
    return fail_errno("write(sem)");

  for (int i = 0; i < 3; ++i) {
    v = 0;
    if (read(efd_sem, &v, sizeof(v)) != (ssize_t)sizeof(v) || v != 1) {
      fprintf(stderr, "FAIL: sem read[%d]=%llu, expected 1\n",
              i, (unsigned long long)v);
      return 1;
    }
  }

  errno = 0;
  if (read(efd_sem, &v, sizeof(v)) != -1 ||
      (errno != EAGAIN && errno != EWOULDBLOCK)) {
    fprintf(stderr, "FAIL: drained sem read errno=%d\n", errno);
    return 1;
  }

  if (close(efd_sum) != 0 || close(efd_sem) != 0)
    return fail_errno("close(sum/sem)");
  return 0;
}

static void *worker_notify(void *arg) {
  int efd = *(int *)arg;
  uint64_t val = 7;
  struct timespec ts = { .tv_sec = 0, .tv_nsec = 2000000L };
  nanosleep(&ts, NULL);
  if (write(efd, &val, sizeof(val)) != (ssize_t)sizeof(val))
    return (void *)(uintptr_t)1;
  return NULL;
}

static int test_epoll_cross_thread(void) {
  int efd, epfd, rc;
  struct epoll_event ev, out_ev;
  pthread_t th;
  void *ret = NULL;
  uint64_t val = 0;

  efd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
  if (efd < 0)
    return fail_errno("eventfd(epoll)");
  epfd = epoll_create1(EPOLL_CLOEXEC);
  if (epfd < 0)
    return fail_errno("epoll_create1");

  memset(&ev, 0, sizeof(ev));
  ev.events = EPOLLIN;
  ev.data.fd = efd;
  if (epoll_ctl(epfd, EPOLL_CTL_ADD, efd, &ev) != 0)
    return fail_errno("epoll_ctl(ADD)");

  if (pthread_create(&th, NULL, worker_notify, &efd) != 0)
    return fail_errno("pthread_create");

  do {
    rc = epoll_wait(epfd, &out_ev, 1, 1000);
  } while (rc == -1 && errno == EINTR);
  if (rc != 1 || out_ev.data.fd != efd || (out_ev.events & EPOLLIN) == 0) {
    fprintf(stderr, "FAIL: epoll_wait rc=%d events=0x%x (errno=%d)\n",
            rc, out_ev.events, errno);
    return 1;
  }

  if (read(efd, &val, sizeof(val)) != (ssize_t)sizeof(val) || val != 7) {
    fprintf(stderr, "FAIL: read(efd)=%llu, expected 7\n",
            (unsigned long long)val);
    return 1;
  }

  if (epoll_ctl(epfd, EPOLL_CTL_DEL, efd, NULL) != 0)
    return fail_errno("epoll_ctl(DEL)");

  val = 1;
  if (write(efd, &val, sizeof(val)) != (ssize_t)sizeof(val))
    return fail_errno("write(after DEL)");
  if (epoll_wait(epfd, &out_ev, 1, 0) != 0) {
    fprintf(stderr, "FAIL: epoll_wait fired after EPOLL_CTL_DEL\n");
    return 1;
  }

  if (pthread_join(th, &ret) != 0 || ret != NULL) {
    fprintf(stderr, "FAIL: worker_notify failed\n");
    return 1;
  }

  if (close(epfd) != 0 || close(efd) != 0)
    return fail_errno("close(epoll/efd)");
  return 0;
}

int main(void) {
  if (test_summation_and_semaphore() != 0)
    return 1;
  if (test_epoll_cross_thread() != 0)
    return 1;
  printf("EVENTFD_EPOLL_IPC_ALL_OK\n");
  return 0;
}
