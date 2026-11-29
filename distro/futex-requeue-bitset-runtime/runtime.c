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
  fprintf(stderr, "futex-requeue-bitset-runtime: %s (errno=%d: %s)\n", what,
          errno, strerror(errno));
  exit(1);
}

static long sys_futex(volatile uint32_t *uaddr, int op, uint32_t val,
                      const struct timespec *timeout, volatile uint32_t *uaddr2,
                      uint32_t val3) {
  return syscall(SYS_futex, uaddr, op, val, timeout, uaddr2, val3);
}

static void add_ms(struct timespec *ts, long ms) {
  ts->tv_sec += ms / 1000L;
  ts->tv_nsec += (ms % 1000L) * 1000000L;
  if (ts->tv_nsec >= 1000000000L) {
    ts->tv_sec += 1;
    ts->tv_nsec -= 1000000000L;
  }
}

struct bitset_worker_ctx {
  volatile uint32_t *word;
  uint32_t mask;
  atomic_int ready;
  atomic_int done;
};

static void *bitset_worker(void *arg) {
  struct bitset_worker_ctx *ctx = (struct bitset_worker_ctx *)arg;
  atomic_store_explicit(&ctx->ready, 1, memory_order_release);
  for (;;) {
    long rc = sys_futex(ctx->word, FUTEX_WAIT_BITSET | FUTEX_PRIVATE_FLAG, 0,
                        NULL, NULL, ctx->mask);
    if (rc == 0) {
      break;
    }
    if (errno == EAGAIN) {
      break;
    }
    require(errno == EINTR, "FUTEX_WAIT_BITSET");
  }
  atomic_store_explicit(&ctx->done, 1, memory_order_release);
  return NULL;
}

struct requeue_ctx {
  volatile uint32_t src;
  volatile uint32_t dst;
  atomic_int ready;
  atomic_int done;
};

static void *requeue_worker(void *arg) {
  struct requeue_ctx *ctx = (struct requeue_ctx *)arg;
  atomic_store_explicit(&ctx->ready, 1, memory_order_release);
  for (;;) {
    long rc = sys_futex(&ctx->src, FUTEX_WAIT | FUTEX_PRIVATE_FLAG, 0, NULL,
                        NULL, 0);
    if (rc == 0) {
      break;
    }
    if (errno == EAGAIN) {
      break;
    }
    require(errno == EINTR, "requeue FUTEX_WAIT");
  }
  atomic_store_explicit(&ctx->done, 1, memory_order_release);
  return NULL;
}

static void test_bitset_selective_wake(void) {
  volatile uint32_t word = 0;
  struct bitset_worker_ctx ctx_a = {
      .word = &word,
      .mask = 0x01U,
  };
  struct bitset_worker_ctx ctx_b = {
      .word = &word,
      .mask = 0x02U,
  };
  atomic_init(&ctx_a.ready, 0);
  atomic_init(&ctx_a.done, 0);
  atomic_init(&ctx_b.ready, 0);
  atomic_init(&ctx_b.done, 0);

  pthread_t ta;
  pthread_t tb;
  require(pthread_create(&ta, NULL, bitset_worker, &ctx_a) == 0,
          "pthread_create bitset a");
  require(pthread_create(&tb, NULL, bitset_worker, &ctx_b) == 0,
          "pthread_create bitset b");

  while (atomic_load_explicit(&ctx_a.ready, memory_order_acquire) == 0 ||
         atomic_load_explicit(&ctx_b.ready, memory_order_acquire) == 0) {
    sched_yield();
  }
  struct timespec settle = {.tv_sec = 0, .tv_nsec = 10000000L};
  nanosleep(&settle, NULL);

  require(sys_futex(&word, FUTEX_WAKE_BITSET | FUTEX_PRIVATE_FLAG, 2, NULL,
                    NULL, 0x08U) == 0,
          "FUTEX_WAKE_BITSET miss 0x08");
  require(atomic_load_explicit(&ctx_a.done, memory_order_acquire) == 0 &&
              atomic_load_explicit(&ctx_b.done, memory_order_acquire) == 0,
          "neither bitset worker woke on miss");

  long woke_b = sys_futex(&word, FUTEX_WAKE_BITSET | FUTEX_PRIVATE_FLAG, 2,
                          NULL, NULL, 0x02U);
  require(woke_b == 1, "FUTEX_WAKE_BITSET hit 0x02");
  require(pthread_join(tb, NULL) == 0, "pthread_join bitset b");
  require(atomic_load_explicit(&ctx_b.done, memory_order_acquire) == 1,
          "bitset worker b done");
  require(atomic_load_explicit(&ctx_a.done, memory_order_acquire) == 0,
          "bitset worker a still parked");

  __atomic_store_n(&word, 1U, __ATOMIC_RELEASE);
  long woke_a = sys_futex(&word, FUTEX_WAKE_BITSET | FUTEX_PRIVATE_FLAG, 2,
                          NULL, NULL, 0x01U);
  require(woke_a == 1, "FUTEX_WAKE_BITSET hit 0x01");
  require(pthread_join(ta, NULL) == 0, "pthread_join bitset a");
  require(atomic_load_explicit(&ctx_a.done, memory_order_acquire) == 1,
          "bitset worker a done");
}

static void test_bitset_timeout(void) {
  volatile uint32_t word = 0;
  struct timespec mono_deadline;
  require(clock_gettime(CLOCK_MONOTONIC, &mono_deadline) == 0,
          "clock_gettime monotonic");
  add_ms(&mono_deadline, 20);
  long rc = sys_futex(&word, FUTEX_WAIT_BITSET | FUTEX_PRIVATE_FLAG, 0,
                      &mono_deadline, NULL, 0x01U);
  require(rc == -1 && errno == ETIMEDOUT,
          "FUTEX_WAIT_BITSET CLOCK_MONOTONIC ETIMEDOUT");

  struct timespec real_deadline;
  require(clock_gettime(CLOCK_REALTIME, &real_deadline) == 0,
          "clock_gettime realtime");
  add_ms(&real_deadline, 20);
  rc = sys_futex(&word,
                 FUTEX_WAIT_BITSET | FUTEX_PRIVATE_FLAG | FUTEX_CLOCK_REALTIME,
                 0, &real_deadline, NULL, 0x01U);
  require(rc == -1 && errno == ETIMEDOUT,
          "FUTEX_WAIT_BITSET FUTEX_CLOCK_REALTIME ETIMEDOUT");
}

static void test_cmp_requeue(void) {
  struct requeue_ctx rctx;
  rctx.src = 0;
  rctx.dst = 0;
  atomic_init(&rctx.ready, 0);
  atomic_init(&rctx.done, 0);

  long mismatch = sys_futex(&rctx.src, FUTEX_CMP_REQUEUE | FUTEX_PRIVATE_FLAG,
                            0, (const struct timespec *)(uintptr_t)1U,
                            &rctx.dst, 99U);
  require(mismatch == -1 && errno == EAGAIN, "FUTEX_CMP_REQUEUE mismatch");

  pthread_t trq;
  require(pthread_create(&trq, NULL, requeue_worker, &rctx) == 0,
          "pthread_create requeue");
  while (atomic_load_explicit(&rctx.ready, memory_order_acquire) == 0) {
    sched_yield();
  }
  struct timespec settle = {.tv_sec = 0, .tv_nsec = 10000000L};
  nanosleep(&settle, NULL);

  long req = sys_futex(&rctx.src, FUTEX_CMP_REQUEUE | FUTEX_PRIVATE_FLAG, 0,
                       (const struct timespec *)(uintptr_t)1U, &rctx.dst, 0U);
  require(req == 1, "FUTEX_CMP_REQUEUE moved 1");
  require(sys_futex(&rctx.src, FUTEX_WAKE | FUTEX_PRIVATE_FLAG, 1, NULL, NULL,
                    0) == 0,
          "src has no remaining waiters");
  require(atomic_load_explicit(&rctx.done, memory_order_acquire) == 0,
          "requeued worker still parked on dst");

  __atomic_store_n(&rctx.dst, 1U, __ATOMIC_RELEASE);
  require(sys_futex(&rctx.dst, FUTEX_WAKE | FUTEX_PRIVATE_FLAG, 1, NULL, NULL,
                    0) == 1,
          "FUTEX_WAKE dst");
  require(pthread_join(trq, NULL) == 0, "pthread_join requeue");
  require(atomic_load_explicit(&rctx.done, memory_order_acquire) == 1,
          "requeue worker done");
}

int main(void) {
  test_bitset_selective_wake();
  test_bitset_timeout();
  test_cmp_requeue();
  printf("FUTEX_REQUEUE_BITSET_ALL_OK\n");
  return 0;
}
