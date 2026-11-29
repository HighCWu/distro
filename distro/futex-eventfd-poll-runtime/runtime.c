#define _GNU_SOURCE
#include <errno.h>
#include <linux/futex.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#ifndef FUTEX_WAIT_PRIVATE
#define FUTEX_WAIT_PRIVATE (FUTEX_WAIT | FUTEX_PRIVATE_FLAG)
#endif
#ifndef FUTEX_WAKE_PRIVATE
#define FUTEX_WAKE_PRIVATE (FUTEX_WAKE | FUTEX_PRIVATE_FLAG)
#endif
#ifndef FUTEX_REQUEUE_PRIVATE
#define FUTEX_REQUEUE_PRIVATE (FUTEX_REQUEUE | FUTEX_PRIVATE_FLAG)
#endif

static int fail_errno(const char *msg) {
  fprintf(stderr, "FAIL: %s: %s (errno=%d)\n", msg, strerror(errno), errno);
  return 1;
}

static long sys_futex(atomic_uint *uaddr, int op, uint32_t val,
                      const struct timespec *timeout, atomic_uint *uaddr2,
                      uint32_t val3) {
  return syscall(SYS_futex, uaddr, (long)op, (unsigned long)val, timeout,
                 uaddr2, (unsigned long)val3);
}

struct futex_waiter_ctx {
  atomic_uint futex_a;
  atomic_uint futex_b;
  atomic_int ready_cnt;
  atomic_int done_cnt;
};

static void *futex_wait_worker(void *arg) {
  struct futex_waiter_ctx *ctx = (struct futex_waiter_ctx *)arg;
  atomic_fetch_add(&ctx->ready_cnt, 1);
  while (atomic_load(&ctx->futex_a) == 0 && atomic_load(&ctx->futex_b) == 0) {
    long rc = sys_futex(&ctx->futex_a, FUTEX_WAIT_PRIVATE, 0, NULL, NULL, 0);
    if (rc == -1 && errno != EAGAIN && errno != EINTR)
      return (void *)(uintptr_t)1;
  }
  while (atomic_load(&ctx->futex_a) == 0 && atomic_load(&ctx->futex_b) == 0)
    sched_yield();
  atomic_fetch_add(&ctx->done_cnt, 1);
  return NULL;
}

static int test_futex(void) {
  struct futex_waiter_ctx ctx;
  struct timespec ts;
  pthread_t t[2];

  atomic_init(&ctx.futex_a, 1);
  atomic_init(&ctx.futex_b, 0);
  atomic_init(&ctx.ready_cnt, 0);
  atomic_init(&ctx.done_cnt, 0);

  /* 1. Mismatch -> EAGAIN. */
  errno = 0;
  if (sys_futex(&ctx.futex_a, FUTEX_WAIT_PRIVATE, 0, NULL, NULL, 0) != -1 ||
      errno != EAGAIN) {
    fprintf(stderr, "FAIL: futex mismatch expected EAGAIN, errno=%d\n", errno);
    return 1;
  }

  /* 2. Short timeout -> ETIMEDOUT. */
  atomic_store(&ctx.futex_a, 0);
  ts.tv_sec = 0;
  ts.tv_nsec = 2000000L;
  errno = 0;
  if (sys_futex(&ctx.futex_a, FUTEX_WAIT_PRIVATE, 0, &ts, NULL, 0) != -1 ||
      errno != ETIMEDOUT) {
    fprintf(stderr, "FAIL: futex timeout expected ETIMEDOUT, errno=%d\n",
            errno);
    return 1;
  }

  /* 3. Cross-thread FUTEX_REQUEUE_PRIVATE + FUTEX_WAKE_PRIVATE. */
  for (int i = 0; i < 2; ++i) {
    if (pthread_create(&t[i], NULL, futex_wait_worker, &ctx) != 0)
      return fail_errno("pthread_create(futex)");
  }

  while (atomic_load(&ctx.ready_cnt) < 2)
    sched_yield();

  ts.tv_sec = 0;
  ts.tv_nsec = 5000000L;
  nanosleep(&ts, NULL);

  atomic_store(&ctx.futex_a, 1);
  if (sys_futex(&ctx.futex_a, FUTEX_REQUEUE_PRIVATE, 1,
                (const struct timespec *)(uintptr_t)1, &ctx.futex_b, 0) < 0)
    return fail_errno("futex(FUTEX_REQUEUE_PRIVATE)");

  atomic_store(&ctx.futex_b, 1);
  while (atomic_load(&ctx.done_cnt) < 2) {
    sys_futex(&ctx.futex_b, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0);
    sys_futex(&ctx.futex_a, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0);
    sched_yield();
  }

  for (int i = 0; i < 2; ++i) {
    void *ret = NULL;
    if (pthread_join(t[i], &ret) != 0 || ret != NULL) {
      fprintf(stderr, "FAIL: futex worker[%d] failed\n", i);
      return 1;
    }
  }

  return 0;
}

struct efd_ctx {
  int efd_nb;
  int efd_sem;
};

static void *efd_producer(void *arg) {
  struct efd_ctx *ctx = (struct efd_ctx *)arg;
  uint64_t v1 = 42, v2 = 2;
  struct timespec ts = { .tv_sec = 0, .tv_nsec = 2000000L };

  nanosleep(&ts, NULL);
  if (write(ctx->efd_nb, &v1, sizeof(v1)) != (ssize_t)sizeof(v1))
    return (void *)(uintptr_t)1;
  if (write(ctx->efd_sem, &v2, sizeof(v2)) != (ssize_t)sizeof(v2))
    return (void *)(uintptr_t)2;
  return NULL;
}

static int test_eventfd_poll(void) {
  struct efd_ctx ctx;
  struct pollfd pfds[2];
  pthread_t prod;
  void *ret = NULL;
  uint64_t got = 0;
  int seen_nb = 0, seen_sem = 0;

  ctx.efd_nb = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
  ctx.efd_sem = eventfd(0, EFD_SEMAPHORE | EFD_NONBLOCK | EFD_CLOEXEC);
  if (ctx.efd_nb < 0 || ctx.efd_sem < 0)
    return fail_errno("eventfd");

  if (pthread_create(&prod, NULL, efd_producer, &ctx) != 0)
    return fail_errno("pthread_create(efd_producer)");

  while (!seen_nb || !seen_sem) {
    int rc;
    pfds[0].fd = ctx.efd_nb;
    pfds[0].events = seen_nb ? 0 : POLLIN;
    pfds[0].revents = 0;
    pfds[1].fd = ctx.efd_sem;
    pfds[1].events = seen_sem ? 0 : POLLIN;
    pfds[1].revents = 0;

    do {
      rc = poll(pfds, 2, 1000);
    } while (rc == -1 && errno == EINTR);
    if (rc <= 0)
      return fail_errno("poll(eventfd)");

    if ((pfds[0].revents & POLLIN) != 0) {
      if (read(ctx.efd_nb, &got, sizeof(got)) != (ssize_t)sizeof(got) ||
          got != 42) {
        fprintf(stderr, "FAIL: efd_nb read=%llu\n", (unsigned long long)got);
        return 1;
      }
      errno = 0;
      if (read(ctx.efd_nb, &got, sizeof(got)) != -1 || errno != EAGAIN) {
        fprintf(stderr, "FAIL: efd_nb drain errno=%d\n", errno);
        return 1;
      }
      seen_nb = 1;
    }

    if ((pfds[1].revents & POLLIN) != 0) {
      for (int i = 0; i < 2; ++i) {
        if (read(ctx.efd_sem, &got, sizeof(got)) != (ssize_t)sizeof(got) ||
            got != 1) {
          fprintf(stderr, "FAIL: efd_sem read[%d]=%llu\n",
                  i, (unsigned long long)got);
          return 1;
        }
      }
      errno = 0;
      if (read(ctx.efd_sem, &got, sizeof(got)) != -1 || errno != EAGAIN) {
        fprintf(stderr, "FAIL: efd_sem drain errno=%d\n", errno);
        return 1;
      }
      seen_sem = 1;
    }
  }

  if (pthread_join(prod, &ret) != 0 || ret != NULL) {
    fprintf(stderr, "FAIL: efd_producer failed\n");
    return 1;
  }

  if (close(ctx.efd_nb) != 0 || close(ctx.efd_sem) != 0)
    return fail_errno("close(eventfd)");

  return 0;
}

int main(void) {
  if (test_futex() != 0)
    return 1;
  if (test_eventfd_poll() != 0)
    return 1;
  printf("FUTEX_EVENTFD_POLL_ALL_OK\n");
  return 0;
}
