#define _GNU_SOURCE
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>

static int fail_errno(const char *msg) {
  fprintf(stderr, "FAIL: %s: %s (errno=%d)\n", msg, strerror(errno), errno);
  return 1;
}

static int check_clock(clockid_t clk, const char *name, int check_mono) {
  struct timespec res, t1, t2;

  memset(&res, 0, sizeof(res));
  if (clock_getres(clk, &res) != 0)
    return fail_errno(name);
  if (res.tv_sec < 0 || res.tv_sec > 1 || res.tv_nsec < 0 ||
      res.tv_nsec >= 1000000000L || (res.tv_sec == 0 && res.tv_nsec == 0)) {
    fprintf(stderr, "FAIL: %s invalid res=%lld.%09ld\n",
            name, (long long)res.tv_sec, res.tv_nsec);
    return 1;
  }

  if (clock_gettime(clk, &t1) != 0)
    return fail_errno(name);
  if (t1.tv_sec < 0 || t1.tv_nsec < 0 || t1.tv_nsec >= 1000000000L) {
    fprintf(stderr, "FAIL: %s invalid t1=%lld.%09ld\n",
            name, (long long)t1.tv_sec, t1.tv_nsec);
    return 1;
  }

  if (check_mono) {
    if (clock_gettime(clk, &t2) != 0)
      return fail_errno(name);
    if (t2.tv_sec < t1.tv_sec ||
        (t2.tv_sec == t1.tv_sec && t2.tv_nsec < t1.tv_nsec)) {
      fprintf(stderr, "FAIL: %s went backwards\n", name);
      return 1;
    }
  }

  printf("%s: ok (res=%lld.%09lds t=%lld.%09lds)\n",
         name, (long long)res.tv_sec, res.tv_nsec,
         (long long)t1.tv_sec, t1.tv_nsec);
  return 0;
}

static int test_clocks_and_gettimeofday(void) {
  struct timespec bad_ts;
  struct timeval tv;

  if (check_clock(CLOCK_REALTIME, "CLOCK_REALTIME", 0) != 0)
    return 1;
  if (check_clock(CLOCK_MONOTONIC, "CLOCK_MONOTONIC", 1) != 0)
    return 1;
  if (check_clock(CLOCK_BOOTTIME, "CLOCK_BOOTTIME", 1) != 0)
    return 1;

  errno = 0;
  if (clock_getres((clockid_t)-99, &bad_ts) != -1 || errno != EINVAL) {
    fprintf(stderr, "FAIL: clock_getres(-99) expected EINVAL, errno=%d\n",
            errno);
    return 1;
  }
  errno = 0;
  if (clock_gettime((clockid_t)-99, &bad_ts) != -1 || errno != EINVAL) {
    fprintf(stderr, "FAIL: clock_gettime(-99) expected EINVAL, errno=%d\n",
            errno);
    return 1;
  }

  memset(&tv, 0, sizeof(tv));
  if (gettimeofday(&tv, NULL) != 0)
    return fail_errno("gettimeofday");
  if (tv.tv_sec <= 0 || tv.tv_usec < 0 || tv.tv_usec >= 1000000L) {
    fprintf(stderr, "FAIL: gettimeofday invalid %lld.%06ld\n",
            (long long)tv.tv_sec, (long)tv.tv_usec);
    return 1;
  }

  printf("gettimeofday: ok (sec=%lld)\n", (long long)tv.tv_sec);
  return 0;
}

static int test_priority_and_nice(void) {
  int orig, raised, cur, nret;

  errno = 0;
  orig = getpriority(PRIO_PROCESS, 0);
  if (orig == -1 && errno != 0) {
    if (errno == ENOSYS) {
      printf("priority: skipped (ENOSYS)\n");
      return 0;
    }
    return fail_errno("getpriority(orig)");
  }

  raised = (orig < 18) ? (orig + 1) : 19;
  if (setpriority(PRIO_PROCESS, 0, raised) != 0) {
    if (errno != EPERM && errno != EACCES && errno != ENOSYS)
      return fail_errno("setpriority(raised)");
  } else {
    errno = 0;
    cur = getpriority(PRIO_PROCESS, 0);
    if (cur == -1 && errno != 0)
      return fail_errno("getpriority(raised)");
    if (cur != raised) {
      fprintf(stderr, "FAIL: getpriority=%d, expected %d\n", cur, raised);
      return 1;
    }
    if (setpriority(PRIO_PROCESS, 0, orig) != 0 &&
        errno != EPERM && errno != EACCES)
      return fail_errno("setpriority(restore)");
  }

  errno = 0;
  nret = nice(1);
  if (nret == -1 && errno != 0) {
    if (errno != EPERM && errno != EACCES && errno != ENOSYS)
      return fail_errno("nice(1)");
  } else if (setpriority(PRIO_PROCESS, 0, orig) != 0 &&
             errno != EPERM && errno != EACCES) {
    return fail_errno("setpriority(after nice)");
  }

  errno = 0;
  if (getpriority(999, 0) != -1 || errno != EINVAL) {
    fprintf(stderr, "FAIL: getpriority(999) expected EINVAL, errno=%d\n",
            errno);
    return 1;
  }

  printf("priority_nice: ok (orig=%d)\n", orig);
  return 0;
}

int main(void) {
  if (test_clocks_and_gettimeofday() != 0)
    return 1;
  if (test_priority_and_nice() != 0)
    return 1;
  printf("clock-getres-priority-runtime: PASS\n");
  return 0;
}
