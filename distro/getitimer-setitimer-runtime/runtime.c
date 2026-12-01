/* SPDX-License-Identifier: MIT */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/time.h>
#include <unistd.h>

static volatile sig_atomic_t alarm_count = 0;

static void on_alarm(int sig) {
  if (sig == SIGALRM) {
    alarm_count++;
  }
}

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  struct sigaction sa = {.sa_handler = on_alarm};
  sigemptyset(&sa.sa_mask);
  check_cond(sigaction(SIGALRM, &sa, NULL) == 0, "sigaction SIGALRM");

  struct itimerval cur;
  check_cond(getitimer(ITIMER_REAL, &cur) == 0, "getitimer initial");

  struct itimerval arm = {
      .it_interval = {.tv_sec = 0, .tv_usec = 0},
      .it_value = {.tv_sec = 0, .tv_usec = 10000},
  };
  struct itimerval prev;
  check_cond(setitimer(ITIMER_REAL, &arm, &prev) == 0,
             "setitimer arm 10ms");

  struct itimerval mid;
  check_cond(getitimer(ITIMER_REAL, &mid) == 0, "getitimer while armed");
  check_cond(mid.it_value.tv_sec == 0 && mid.it_value.tv_usec <= 10000,
             "getitimer remaining <= 10ms");

  while (alarm_count == 0) {
    pause();
  }
  check_cond(alarm_count == 1, "SIGALRM delivered once");

  struct itimerval after;
  check_cond(getitimer(ITIMER_REAL, &after) == 0, "getitimer after fire");
  check_cond(after.it_value.tv_sec == 0 && after.it_value.tv_usec == 0,
             "one-shot itimer disarmed after fire");

  struct itimerval disarm = {
      .it_interval = {.tv_sec = 0, .tv_usec = 0},
      .it_value = {.tv_sec = 0, .tv_usec = 0},
  };
  check_cond(setitimer(ITIMER_REAL, &disarm, NULL) == 0,
             "setitimer disarm");

  errno = 0;
  check_cond(getitimer(-1, &cur) == -1 && errno == EINVAL,
             "getitimer invalid which returns EINVAL");
  errno = 0;
  check_cond(setitimer(-1, &disarm, NULL) == -1 && errno == EINVAL,
             "setitimer invalid which returns EINVAL");

  printf("GETITIMER_SETITIMER_ALL_OK\n");
  return 0;
}
