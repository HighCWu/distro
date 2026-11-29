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
  fprintf(stderr, "futex-wake-op-runtime: %s (errno=%d: %s)\n", what, errno,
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
  atomic_int ready;
  atomic_int done;
};

static void *wait_worker(void *arg) {
  struct wait_ctx *ctx = (struct wait_ctx *)arg;
  atomic_store_explicit(&ctx->ready, 1, memory_order_release);
  for (;;) {
    long rc = sys_futex(&ctx->word, FUTEX_WAIT_PRIVATE, 0, NULL, NULL, 0);
    if (rc == 0 || errno == EAGAIN) {
      break;
    }
    require(errno == EINTR, "FUTEX_WAIT_PRIVATE");
  }
  atomic_store_explicit(&ctx->done, 1, memory_order_release);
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
          "FUTEX_WAIT_PRIVATE EAGAIN");

  struct wait_ctx wctx = {.word = 0};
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

  struct wait_ctx op1 = {.word = 0};
  struct wait_ctx op2 = {.word = 0};
  atomic_init(&op1.ready, 0);
  atomic_init(&op1.done, 0);
  atomic_init(&op2.ready, 0);
  atomic_init(&op2.done, 0);
  pthread_t t1;
  pthread_t t2;
  require(pthread_create(&t1, NULL, wait_worker, &op1) == 0,
          "pthread_create op1");
  require(pthread_create(&t2, NULL, wait_worker, &op2) == 0,
          "pthread_create op2");
  settle_until_ready(&op1.ready);
  settle_until_ready(&op2.ready);

  __atomic_store_n(&op1.word, 1U, __ATOMIC_RELEASE);
  uint32_t wake_op_val =
      (uint32_t)FUTEX_OP(FUTEX_OP_SET, 1, FUTEX_OP_CMP_EQ, 0);
  long woke = sys_futex(&op1.word, FUTEX_WAKE_OP | FUTEX_PRIVATE_FLAG, 1,
                        (const struct timespec *)(uintptr_t)1U, &op2.word,
                        wake_op_val);
  require(woke == 2, "FUTEX_WAKE_OP woke both");
  require(__atomic_load_n(&op2.word, __ATOMIC_ACQUIRE) == 1U,
          "FUTEX_WAKE_OP updated op2.word to 1");
  require(pthread_join(t1, NULL) == 0 && pthread_join(t2, NULL) == 0,
          "pthread_join wake_op");

  uint32_t add_op = (uint32_t)FUTEX_OP(FUTEX_OP_ADD, 5, FUTEX_OP_CMP_NE, 99);
  require(sys_futex(&op1.word, FUTEX_WAKE_OP | FUTEX_PRIVATE_FLAG, 1,
                    (const struct timespec *)(uintptr_t)1U, &op2.word,
                    add_op) == 0,
          "FUTEX_WAKE_OP add with 0 waiters");
  require(__atomic_load_n(&op2.word, __ATOMIC_ACQUIRE) == 6U,
          "FUTEX_WAKE_OP added 5 -> 6");

  struct wait_ctx rctx = {.word = 0};
  volatile uint32_t dst = 0;
  atomic_init(&rctx.ready, 0);
  atomic_init(&rctx.done, 0);
  require(sys_futex(&rctx.word, FUTEX_CMP_REQUEUE_PRIVATE, 0,
                    (const struct timespec *)(uintptr_t)1U, &dst, 77U) == -1 &&
              errno == EAGAIN,
          "FUTEX_CMP_REQUEUE_PRIVATE EAGAIN");

  pthread_t trq;
  require(pthread_create(&trq, NULL, wait_worker, &rctx) == 0,
          "pthread_create requeue");
  settle_until_ready(&rctx.ready);
  require(sys_futex(&rctx.word, FUTEX_CMP_REQUEUE_PRIVATE, 0,
                    (const struct timespec *)(uintptr_t)1U, &dst, 0U) == 1,
          "FUTEX_CMP_REQUEUE_PRIVATE moved 1");
  require(sys_futex(&rctx.word, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0) == 0,
          "src empty after requeue");
  __atomic_store_n(&dst, 1U, __ATOMIC_RELEASE);
  require(sys_futex(&dst, FUTEX_WAKE_PRIVATE, 1, NULL, NULL, 0) == 1,
          "FUTEX_WAKE_PRIVATE dst");
  require(pthread_join(trq, NULL) == 0, "pthread_join requeue");
  require(atomic_load_explicit(&rctx.done, memory_order_acquire) == 1,
          "requeue worker done");

  printf("FUTEX_WAKE_OP_ALL_OK\n");
  return 0;
}
