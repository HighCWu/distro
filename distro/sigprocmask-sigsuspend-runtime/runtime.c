#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static volatile sig_atomic_t g_usr1 = 0;
static volatile sig_atomic_t g_usr2 = 0;

static int fail_errno(const char *msg) {
  fprintf(stderr, "FAIL: %s: %s (errno=%d)\n", msg, strerror(errno), errno);
  return 1;
}

static void on_sigusr(int sig) {
  if (sig == SIGUSR1)
    g_usr1++;
  else if (sig == SIGUSR2)
    g_usr2++;
}

int main(void) {
  struct sigaction sa, old1, old2;
  sigset_t both, only_usr1, susp_mask, orig, pend, cur;

  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = on_sigusr;
  sigemptyset(&sa.sa_mask);
  sa.sa_flags = SA_RESTART;
  if (sigaction(SIGUSR1, &sa, &old1) != 0)
    return fail_errno("sigaction(SIGUSR1)");
  if (sigaction(SIGUSR2, &sa, &old2) != 0)
    return fail_errno("sigaction(SIGUSR2)");

  sigemptyset(&both);
  sigaddset(&both, SIGUSR1);
  sigaddset(&both, SIGUSR2);
  sigemptyset(&only_usr1);
  sigaddset(&only_usr1, SIGUSR1);

  /* 1. SIG_BLOCK + sigpending + SIG_UNBLOCK(SIGUSR1). */
  if (sigprocmask(SIG_BLOCK, &both, &orig) != 0)
    return fail_errno("sigprocmask(SIG_BLOCK)");

  if (raise(SIGUSR1) != 0 || raise(SIGUSR2) != 0)
    return fail_errno("raise(SIGUSR1/2)");

  if (g_usr1 != 0 || g_usr2 != 0) {
    fprintf(stderr, "FAIL: blocked signal delivered prematurely (%d, %d)\n",
            (int)g_usr1, (int)g_usr2);
    return 1;
  }

  sigemptyset(&pend);
  if (sigpending(&pend) != 0)
    return fail_errno("sigpending(1)");
  if (!sigismember(&pend, SIGUSR1) || !sigismember(&pend, SIGUSR2)) {
    fprintf(stderr, "FAIL: expected both SIGUSR1 and SIGUSR2 pending\n");
    return 1;
  }

  if (sigprocmask(SIG_UNBLOCK, &only_usr1, NULL) != 0)
    return fail_errno("sigprocmask(SIG_UNBLOCK, SIGUSR1)");
  if (g_usr1 != 1 || g_usr2 != 0) {
    fprintf(stderr, "FAIL: after unblock USR1 got usr1=%d usr2=%d\n",
            (int)g_usr1, (int)g_usr2);
    return 1;
  }

  sigemptyset(&pend);
  if (sigpending(&pend) != 0)
    return fail_errno("sigpending(2)");
  if (sigismember(&pend, SIGUSR1) || !sigismember(&pend, SIGUSR2)) {
    fprintf(stderr, "FAIL: unexpected pending state after unblock USR1\n");
    return 1;
  }

  /* 2. sigsuspend unmasks SIGUSR2 atomically and restores mask on return. */
  susp_mask = both;
  sigdelset(&susp_mask, SIGUSR2);
  errno = 0;
  if (sigsuspend(&susp_mask) != -1 || errno != EINTR) {
    fprintf(stderr, "FAIL: sigsuspend(SIGUSR2) expected EINTR, errno=%d\n",
            errno);
    return 1;
  }
  if (g_usr2 != 1) {
    fprintf(stderr, "FAIL: sigsuspend did not deliver SIGUSR2\n");
    return 1;
  }

  sigemptyset(&cur);
  if (sigprocmask(SIG_SETMASK, NULL, &cur) != 0)
    return fail_errno("sigprocmask(query)");
  if (!sigismember(&cur, SIGUSR2) || sigismember(&cur, SIGUSR1)) {
    fprintf(stderr, "FAIL: sigsuspend did not restore caller sigmask\n");
    return 1;
  }

  /* 3. SIG_SETMASK + sigsuspend on SIGUSR1 + final restore. */
  if (sigprocmask(SIG_SETMASK, &only_usr1, NULL) != 0)
    return fail_errno("sigprocmask(SIG_SETMASK, only_usr1)");
  if (raise(SIGUSR1) != 0)
    return fail_errno("raise(SIGUSR1 #2)");
  if (g_usr1 != 1) {
    fprintf(stderr, "FAIL: SIGUSR1 #2 delivered while blocked\n");
    return 1;
  }
  errno = 0;
  if (sigsuspend(&orig) != -1 || errno != EINTR || g_usr1 != 2) {
    fprintf(stderr, "FAIL: second sigsuspend g_usr1=%d errno=%d\n",
            (int)g_usr1, errno);
    return 1;
  }

  if (sigprocmask(SIG_SETMASK, &orig, NULL) != 0)
    return fail_errno("sigprocmask(restore orig)");
  if (sigaction(SIGUSR1, &old1, NULL) != 0 ||
      sigaction(SIGUSR2, &old2, NULL) != 0)
    return fail_errno("sigaction(restore)");

  printf("sigprocmask-sigsuspend-runtime: PASS\n");
  return 0;
}
