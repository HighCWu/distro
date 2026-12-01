/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/syscall.h>
#include <unistd.h>
#ifndef __wasm__
#include <sys/wait.h>
#endif

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

static pid_t query_tid(void) {
  return (pid_t)syscall(SYS_gettid);
}

int main(void) {
  pid_t pid = getpid();
  pid_t ppid = getppid();
  pid_t tid = query_tid();

  check_cond(pid > 0, "getpid > 0");
  check_cond(ppid > 0, "getppid > 0");
  check_cond(ppid != pid, "getppid != getpid");
  check_cond(tid == pid, "main thread gettid == getpid");
  check_cond(getpid() == pid && getppid() == ppid,
             "repeated getpid/getppid stable");

#ifndef __wasm__
  pid_t child = fork();
  check_cond(child >= 0, "fork");
  if (child == 0) {
    pid_t cpid = getpid();
    pid_t cppid = getppid();
    pid_t ctid = query_tid();
    if (cpid <= 0 || cpid == pid || cppid != pid || ctid != cpid) {
      _exit(2);
    }
    _exit(0);
  }
  int status = 0;
  check_cond(waitpid(child, &status, 0) == child, "waitpid");
  check_cond(WIFEXITED(status) && WEXITSTATUS(status) == 0,
             "child getpid/getppid/gettid matched parent");
#endif

  printf("GETPID_GETPPID_ALL_OK\n");
  return 0;
}
