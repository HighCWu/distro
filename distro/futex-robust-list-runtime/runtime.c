#define _GNU_SOURCE
#include <errno.h>
#include <linux/futex.h>
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>

#ifndef SYS_futex
#define SYS_futex 98
#endif

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "futex-robust-list-runtime: %s (errno=%d: %s)\n", what, errno,
          strerror(errno));
  exit(1);
}

static long sys_futex(volatile uint32_t *uaddr, int op, uint32_t val,
                      const struct timespec *timeout, volatile uint32_t *uaddr2,
                      uint32_t val3) {
  return syscall(SYS_futex, uaddr, op, val, timeout, uaddr2, val3);
}

struct worker_ctx {
  volatile uint32_t word;
  atomic_int ready;
  atomic_int done;
};

static void *futex_robust_worker(void *arg) {
  struct worker_ctx *ctx = (struct worker_ctx *)arg;
  struct robust_list_head head;
  memset(&head, 0, sizeof(head));
  head.list.next = &head.list;

  require(syscall(SYS_set_robust_list, &head, sizeof(head)) == 0,
          "worker set_robust_list");
  struct robust_list_head *got = NULL;
  size_t got_len = 0;
  require(syscall(SYS_get_robust_list, 0, &got, &got_len) == 0 &&
              got == &head && got_len == sizeof(head),
          "worker get_robust_list");
  require(syscall(SYS_set_robust_list, &head, sizeof(head) + 8) == -1 &&
              errno == EINVAL,
          "set_robust_list invalid len EINVAL");

  atomic_store_explicit(&ctx->ready, 1, memory_order_release);
  for (;;) {
    long rc = sys_futex(&ctx->word, FUTEX_WAIT_PRIVATE, 0, NULL, NULL, 0);
    if (rc == 0 || errno == EAGAIN) {
      break;
    }
    require(errno == EINTR, "worker FUTEX_WAIT_PRIVATE");
  }
  atomic_store_explicit(&ctx->done, 1, memory_order_release);
  return NULL;
}

int main(void) {
  volatile uint32_t quick = 1U;
  require(sys_futex(&quick, FUTEX_WAIT_PRIVATE, 0, NULL, NULL, 0) == -1 &&
              errno == EAGAIN,
          "FUTEX_WAIT_PRIVATE EAGAIN");

  struct worker_ctx ctx = {.word = 0};
  atomic_init(&ctx.ready, 0);
  atomic_init(&ctx.done, 0);
  pthread_t th;
  require(pthread_create(&th, NULL, futex_robust_worker, &ctx) == 0,
          "pthread_create worker");
  while (atomic_load_explicit(&ctx.ready, memory_order_acquire) == 0) {
    sched_yield();
  }
  struct timespec settle = {.tv_sec = 0, .tv_nsec = 10000000L};
  nanosleep(&settle, NULL);

  __atomic_store_n(&ctx.word, 1U, __ATOMIC_RELEASE);
  require(sys_futex(&ctx.word, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0) == 1,
          "FUTEX_WAKE_PRIVATE");
  require(pthread_join(th, NULL) == 0, "pthread_join worker");
  require(atomic_load_explicit(&ctx.done, memory_order_acquire) == 1,
          "worker done");

  printf("FUTEX_ROBUST_LIST_ALL_OK\n");
  return 0;
}
