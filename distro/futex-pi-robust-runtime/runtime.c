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
  fprintf(stderr, "futex-pi-robust-runtime: %s (errno=%d: %s)\n", what, errno,
          strerror(errno));
  exit(1);
}

static long sys_futex(volatile uint32_t *uaddr, int op, uint32_t val,
                      const struct timespec *timeout, volatile uint32_t *uaddr2,
                      uint32_t val3) {
  return syscall(SYS_futex, uaddr, op, val, timeout, uaddr2, val3);
}

struct wait_ctx {
  volatile uint32_t word;
  int use_bitset;
  uint32_t mask;
  atomic_int ready;
  atomic_int done;
};

static void *wait_worker(void *arg) {
  struct wait_ctx *ctx = (struct wait_ctx *)arg;
  atomic_store_explicit(&ctx->ready, 1, memory_order_release);
  for (;;) {
    long rc = ctx->use_bitset
                  ? sys_futex(&ctx->word, FUTEX_WAIT_BITSET_PRIVATE, 0, NULL,
                              NULL, ctx->mask)
                  : sys_futex(&ctx->word, FUTEX_WAIT_PRIVATE, 0, NULL, NULL, 0);
    if (rc == 0 || errno == EAGAIN) {
      break;
    }
    require(errno == EINTR, "worker futex wait");
  }
  atomic_store_explicit(&ctx->done, 1, memory_order_release);
  return NULL;
}

static void *robust_worker(void *arg) {
  (void)arg;
  struct robust_list_head head;
  memset(&head, 0, sizeof(head));
  head.list.next = &head.list;

  require(syscall(SYS_set_robust_list, &head, sizeof(head)) == 0,
          "set_robust_list");

  struct robust_list_head *got_head = NULL;
  size_t got_len = 0;
  require(syscall(SYS_get_robust_list, 0, &got_head, &got_len) == 0,
          "get_robust_list");
  require(got_head == &head && got_len == sizeof(head),
          "get_robust_list matches registered head");
  return NULL;
}

static void settle_until_ready(atomic_int *ready) {
  while (atomic_load_explicit(ready, memory_order_acquire) == 0) {
    sched_yield();
  }
  struct timespec settle = {.tv_sec = 0, .tv_nsec = 10000000L};
  nanosleep(&settle, NULL);
}

int main(void) {
  volatile uint32_t quick = 1U;
  require(sys_futex(&quick, FUTEX_WAIT_PRIVATE, 0, NULL, NULL, 0) == -1 &&
              errno == EAGAIN,
          "FUTEX_WAIT_PRIVATE EAGAIN mismatch");

  struct wait_ctx wctx = {.word = 0, .use_bitset = 0, .mask = 0};
  atomic_init(&wctx.ready, 0);
  atomic_init(&wctx.done, 0);
  pthread_t tw;
  require(pthread_create(&tw, NULL, wait_worker, &wctx) == 0,
          "pthread_create wait");
  settle_until_ready(&wctx.ready);
  __atomic_store_n(&wctx.word, 1U, __ATOMIC_RELEASE);
  require(sys_futex(&wctx.word, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0) == 1,
          "FUTEX_WAKE_PRIVATE");
  require(pthread_join(tw, NULL) == 0, "pthread_join wait");
  require(atomic_load_explicit(&wctx.done, memory_order_acquire) == 1,
          "wait worker done");

  struct wait_ctx rctx = {.word = 0, .use_bitset = 0, .mask = 0};
  volatile uint32_t dst = 0;
  atomic_init(&rctx.ready, 0);
  atomic_init(&rctx.done, 0);
  pthread_t trq;
  require(pthread_create(&trq, NULL, wait_worker, &rctx) == 0,
          "pthread_create requeue");
  settle_until_ready(&rctx.ready);
  long req = sys_futex(&rctx.word, FUTEX_REQUEUE_PRIVATE, 0,
                       (const struct timespec *)(uintptr_t)1U, &dst, 0);
  require(req == 1, "FUTEX_REQUEUE_PRIVATE moved 1");
  require(sys_futex(&rctx.word, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0) == 0,
          "src has no waiters after requeue");
  __atomic_store_n(&dst, 1U, __ATOMIC_RELEASE);
  require(sys_futex(&dst, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0) == 1,
          "FUTEX_WAKE_PRIVATE dst");
  require(pthread_join(trq, NULL) == 0, "pthread_join requeue");
  require(atomic_load_explicit(&rctx.done, memory_order_acquire) == 1,
          "requeue worker done");

  struct wait_ctx bctx = {.word = 0, .use_bitset = 1, .mask = 0x04U};
  atomic_init(&bctx.ready, 0);
  atomic_init(&bctx.done, 0);
  pthread_t tbs;
  require(pthread_create(&tbs, NULL, wait_worker, &bctx) == 0,
          "pthread_create bitset");
  settle_until_ready(&bctx.ready);
  require(sys_futex(&bctx.word, FUTEX_WAKE_BITSET_PRIVATE, 1, NULL, NULL,
                    0x02U) == 0,
          "FUTEX_WAKE_BITSET_PRIVATE miss");
  __atomic_store_n(&bctx.word, 1U, __ATOMIC_RELEASE);
  require(sys_futex(&bctx.word, FUTEX_WAKE_BITSET_PRIVATE, 1, NULL, NULL,
                    0x04U) == 1,
          "FUTEX_WAKE_BITSET_PRIVATE hit");
  require(pthread_join(tbs, NULL) == 0, "pthread_join bitset");

  struct timespec deadline;
  require(clock_gettime(CLOCK_MONOTONIC, &deadline) == 0, "clock_gettime");
  deadline.tv_nsec += 20000000L;
  if (deadline.tv_nsec >= 1000000000L) {
    deadline.tv_sec += 1;
    deadline.tv_nsec -= 1000000000L;
  }
  volatile uint32_t tword = 0;
  require(sys_futex(&tword, FUTEX_WAIT_BITSET_PRIVATE, 0, &deadline, NULL,
                    0x01U) == -1 &&
              errno == ETIMEDOUT,
          "FUTEX_WAIT_BITSET_PRIVATE ETIMEDOUT");

  pthread_t trob;
  require(pthread_create(&trob, NULL, robust_worker, NULL) == 0,
          "pthread_create robust");
  require(pthread_join(trob, NULL) == 0, "pthread_join robust");

  printf("FUTEX_ROBUST_ALL_OK\n");
  return 0;
}
