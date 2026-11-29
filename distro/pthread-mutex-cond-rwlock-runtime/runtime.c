#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

static int fail_rc(const char *msg, int rc) {
  fprintf(stderr, "FAIL: %s: %s (rc=%d)\n", msg, strerror(rc), rc);
  return 1;
}

static int test_mutex_types(void) {
  pthread_mutexattr_t attr;
  pthread_mutex_t rec, errchk;
  int rc;

  if ((rc = pthread_mutexattr_init(&attr)) != 0)
    return fail_rc("mutexattr_init", rc);

  if ((rc = pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_RECURSIVE)) != 0 ||
      (rc = pthread_mutex_init(&rec, &attr)) != 0)
    return fail_rc("init recursive mutex", rc);

  if ((rc = pthread_mutex_lock(&rec)) != 0 ||
      (rc = pthread_mutex_lock(&rec)) != 0 ||
      (rc = pthread_mutex_unlock(&rec)) != 0 ||
      (rc = pthread_mutex_unlock(&rec)) != 0)
    return fail_rc("recursive lock/unlock", rc);
  pthread_mutex_destroy(&rec);

  if ((rc = pthread_mutexattr_settype(&attr, PTHREAD_MUTEX_ERRORCHECK)) != 0 ||
      (rc = pthread_mutex_init(&errchk, &attr)) != 0)
    return fail_rc("init errorcheck mutex", rc);

  if ((rc = pthread_mutex_lock(&errchk)) != 0)
    return fail_rc("errorcheck lock", rc);
  rc = pthread_mutex_lock(&errchk);
  if (rc != EDEADLK) {
    fprintf(stderr, "FAIL: errorcheck relock expected EDEADLK, got %d\n", rc);
    return 1;
  }
  if ((rc = pthread_mutex_unlock(&errchk)) != 0)
    return fail_rc("errorcheck unlock", rc);
  rc = pthread_mutex_unlock(&errchk);
  if (rc != EPERM) {
    fprintf(stderr, "FAIL: errorcheck double unlock expected EPERM, got %d\n",
            rc);
    return 1;
  }

  pthread_mutex_destroy(&errchk);
  pthread_mutexattr_destroy(&attr);
  return 0;
}

struct cond_state {
  pthread_mutex_t mtx;
  pthread_cond_t ready_cond;
  pthread_cond_t go_cond;
  int waiters_ready;
  int go;
  int woken;
};

static void *cond_waiter(void *arg) {
  struct cond_state *st = (struct cond_state *)arg;
  pthread_mutex_lock(&st->mtx);
  st->waiters_ready++;
  pthread_cond_signal(&st->ready_cond);
  while (!st->go)
    pthread_cond_wait(&st->go_cond, &st->mtx);
  st->woken++;
  pthread_mutex_unlock(&st->mtx);
  return NULL;
}

static int test_cond_timedwait_broadcast(void) {
  struct cond_state st = {
    .mtx = PTHREAD_MUTEX_INITIALIZER,
    .ready_cond = PTHREAD_COND_INITIALIZER,
    .go_cond = PTHREAD_COND_INITIALIZER,
    .waiters_ready = 0,
    .go = 0,
    .woken = 0,
  };
  struct timespec ts;
  pthread_t t[2];
  int rc;

  if (clock_gettime(CLOCK_REALTIME, &ts) != 0)
    return fail_rc("clock_gettime", errno);
  ts.tv_nsec += 5000000L;
  if (ts.tv_nsec >= 1000000000L) {
    ts.tv_sec += 1;
    ts.tv_nsec -= 1000000000L;
  }

  pthread_mutex_lock(&st.mtx);
  rc = pthread_cond_timedwait(&st.go_cond, &st.mtx, &ts);
  pthread_mutex_unlock(&st.mtx);
  if (rc != ETIMEDOUT) {
    fprintf(stderr, "FAIL: cond_timedwait expected ETIMEDOUT, got %d\n", rc);
    return 1;
  }

  for (int i = 0; i < 2; ++i) {
    if ((rc = pthread_create(&t[i], NULL, cond_waiter, &st)) != 0)
      return fail_rc("pthread_create(cond_waiter)", rc);
  }

  pthread_mutex_lock(&st.mtx);
  while (st.waiters_ready < 2)
    pthread_cond_wait(&st.ready_cond, &st.mtx);
  st.go = 1;
  pthread_cond_broadcast(&st.go_cond);
  pthread_mutex_unlock(&st.mtx);

  for (int i = 0; i < 2; ++i) {
    if ((rc = pthread_join(t[i], NULL)) != 0)
      return fail_rc("pthread_join(cond_waiter)", rc);
  }

  if (st.woken != 2) {
    fprintf(stderr, "FAIL: cond_broadcast woke %d, expected 2\n", st.woken);
    return 1;
  }

  pthread_cond_destroy(&st.go_cond);
  pthread_cond_destroy(&st.ready_cond);
  pthread_mutex_destroy(&st.mtx);
  return 0;
}

struct rw_state {
  pthread_rwlock_t rw;
  pthread_mutex_t mtx;
  pthread_cond_t cond;
  int locked;
  int release;
};

static void *rw_reader(void *arg) {
  struct rw_state *st = (struct rw_state *)arg;
  pthread_rwlock_rdlock(&st->rw);
  pthread_mutex_lock(&st->mtx);
  st->locked = 1;
  pthread_cond_signal(&st->cond);
  while (!st->release)
    pthread_cond_wait(&st->cond, &st->mtx);
  pthread_mutex_unlock(&st->mtx);
  pthread_rwlock_unlock(&st->rw);
  return NULL;
}

static int test_rwlock(void) {
  struct rw_state st = {
    .rw = PTHREAD_RWLOCK_INITIALIZER,
    .mtx = PTHREAD_MUTEX_INITIALIZER,
    .cond = PTHREAD_COND_INITIALIZER,
    .locked = 0,
    .release = 0,
  };
  pthread_t t;
  int rc;

  if ((rc = pthread_create(&t, NULL, rw_reader, &st)) != 0)
    return fail_rc("pthread_create(rw_reader)", rc);

  pthread_mutex_lock(&st.mtx);
  while (!st.locked)
    pthread_cond_wait(&st.cond, &st.mtx);
  pthread_mutex_unlock(&st.mtx);

  if ((rc = pthread_rwlock_rdlock(&st.rw)) != 0)
    return fail_rc("concurrent pthread_rwlock_rdlock", rc);
  rc = pthread_rwlock_trywrlock(&st.rw);
  if (rc != EBUSY) {
    fprintf(stderr, "FAIL: trywrlock while readers hold expected EBUSY, rc=%d\n",
            rc);
    return 1;
  }
  pthread_rwlock_unlock(&st.rw);

  pthread_mutex_lock(&st.mtx);
  st.release = 1;
  pthread_cond_signal(&st.cond);
  pthread_mutex_unlock(&st.mtx);

  if ((rc = pthread_join(t, NULL)) != 0)
    return fail_rc("pthread_join(rw_reader)", rc);

  if ((rc = pthread_rwlock_wrlock(&st.rw)) != 0)
    return fail_rc("pthread_rwlock_wrlock after readers", rc);
  pthread_rwlock_unlock(&st.rw);

  pthread_cond_destroy(&st.cond);
  pthread_mutex_destroy(&st.mtx);
  pthread_rwlock_destroy(&st.rw);
  return 0;
}

struct bar_state {
  pthread_barrier_t bar;
  pthread_mutex_t mtx;
  int serial_count;
  int bad_rc;
};

static void *bar_worker(void *arg) {
  struct bar_state *st = (struct bar_state *)arg;
  int rc = pthread_barrier_wait(&st->bar);
  pthread_mutex_lock(&st->mtx);
  if (rc == PTHREAD_BARRIER_SERIAL_THREAD)
    st->serial_count++;
  else if (rc != 0)
    st->bad_rc++;
  pthread_mutex_unlock(&st->mtx);
  return NULL;
}

static int test_barrier(void) {
  struct bar_state st = {
    .mtx = PTHREAD_MUTEX_INITIALIZER,
    .serial_count = 0,
    .bad_rc = 0,
  };
  pthread_t t[2];
  int rc;

  if ((rc = pthread_barrier_init(&st.bar, NULL, 3)) != 0)
    return fail_rc("pthread_barrier_init", rc);

  for (int i = 0; i < 2; ++i) {
    if ((rc = pthread_create(&t[i], NULL, bar_worker, &st)) != 0)
      return fail_rc("pthread_create(bar_worker)", rc);
  }
  bar_worker(&st);

  for (int i = 0; i < 2; ++i) {
    if ((rc = pthread_join(t[i], NULL)) != 0)
      return fail_rc("pthread_join(bar_worker)", rc);
  }

  if (st.bad_rc != 0 || st.serial_count != 1) {
    fprintf(stderr, "FAIL: barrier serial=%d bad=%d\n",
            st.serial_count, st.bad_rc);
    return 1;
  }

  pthread_barrier_destroy(&st.bar);
  pthread_mutex_destroy(&st.mtx);
  return 0;
}

static pthread_once_t g_once = PTHREAD_ONCE_INIT;
static pthread_mutex_t g_tls_mtx = PTHREAD_MUTEX_INITIALIZER;
static pthread_key_t g_tls_key;
static int g_once_calls = 0;
static int g_dtor_calls = 0;

static void on_once(void) {
  g_once_calls++;
}

static void on_tls_dtor(void *val) {
  (void)val;
  pthread_mutex_lock(&g_tls_mtx);
  g_dtor_calls++;
  pthread_mutex_unlock(&g_tls_mtx);
}

static void *once_tls_worker(void *arg) {
  (void)arg;
  pthread_once(&g_once, on_once);
  pthread_setspecific(g_tls_key, (void *)(uintptr_t)0x1234U);
  if (pthread_getspecific(g_tls_key) != (void *)(uintptr_t)0x1234U)
    return (void *)(uintptr_t)1;
  return NULL;
}

static int test_once_and_tls_key(void) {
  pthread_t t[2];
  int rc;

  if ((rc = pthread_key_create(&g_tls_key, on_tls_dtor)) != 0)
    return fail_rc("pthread_key_create", rc);

  for (int i = 0; i < 2; ++i) {
    if ((rc = pthread_create(&t[i], NULL, once_tls_worker, NULL)) != 0)
      return fail_rc("pthread_create(once_tls)", rc);
  }
  for (int i = 0; i < 2; ++i) {
    void *ret = NULL;
    if ((rc = pthread_join(t[i], &ret)) != 0)
      return fail_rc("pthread_join(once_tls)", rc);
    if (ret != NULL) {
      fprintf(stderr, "FAIL: pthread_getspecific mismatch\n");
      return 1;
    }
  }

  if (g_once_calls != 1 || g_dtor_calls != 2) {
    fprintf(stderr, "FAIL: once=%d (exp 1) dtor=%d (exp 2)\n",
            g_once_calls, g_dtor_calls);
    return 1;
  }

  pthread_key_delete(g_tls_key);
  pthread_mutex_destroy(&g_tls_mtx);
  return 0;
}

int main(void) {
  if (test_mutex_types() != 0)
    return 1;
  if (test_cond_timedwait_broadcast() != 0)
    return 1;
  if (test_rwlock() != 0)
    return 1;
  if (test_barrier() != 0)
    return 1;
  if (test_once_and_tls_key() != 0)
    return 1;
  printf("PTHREAD_SYNC_ALL_OK\n");
  return 0;
}
