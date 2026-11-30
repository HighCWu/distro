#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/signalfd.h>
#include <unistd.h>

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "signalfd-mask-runtime: %s (errno=%d: %s)\n", what, errno,
          strerror(errno));
  exit(1);
}

int main(void) {
  sigset_t mask;
  sigset_t old_mask;
  require(sigemptyset(&mask) == 0, "sigemptyset");
  require(sigaddset(&mask, SIGUSR1) == 0, "sigaddset SIGUSR1");
  require(sigprocmask(SIG_BLOCK, &mask, &old_mask) == 0,
          "sigprocmask block SIGUSR1");

  int sfd = signalfd(-1, &mask, SFD_NONBLOCK | SFD_CLOEXEC);
  require(sfd >= 0, "signalfd create");
  require((fcntl(sfd, F_GETFD) & FD_CLOEXEC) != 0, "sfd cloexec");
  require((fcntl(sfd, F_GETFL) & O_NONBLOCK) != 0, "sfd nonblock");

  struct signalfd_siginfo si;
  require(read(sfd, &si, sizeof(si)) == -1 && errno == EAGAIN,
          "initial read EAGAIN");

  require(kill(getpid(), SIGUSR1) == 0, "kill SIGUSR1");
  memset(&si, 0, sizeof(si));
  require(read(sfd, &si, sizeof(si)) == (ssize_t)sizeof(si), "read SIGUSR1");
  require(si.ssi_signo == SIGUSR1, "si.ssi_signo == SIGUSR1");
  require(si.ssi_pid == (uint32_t)getpid(), "si.ssi_pid == getpid()");
  require(read(sfd, &si, sizeof(si)) == -1 && errno == EAGAIN,
          "drained SIGUSR1 EAGAIN");

  require(sigaddset(&mask, SIGUSR2) == 0, "sigaddset SIGUSR2");
  require(sigprocmask(SIG_BLOCK, &mask, NULL) == 0,
          "sigprocmask block SIGUSR2");
  require(signalfd(sfd, &mask, SFD_NONBLOCK | SFD_CLOEXEC) == sfd,
          "signalfd update mask");

  require(kill(getpid(), SIGUSR2) == 0, "kill SIGUSR2");
  require(kill(getpid(), SIGUSR1) == 0, "kill SIGUSR1 (2)");

  int seen_usr1 = 0;
  int seen_usr2 = 0;
  for (int i = 0; i < 2; i++) {
    memset(&si, 0, sizeof(si));
    require(read(sfd, &si, sizeof(si)) == (ssize_t)sizeof(si),
            "read multi-signal");
    if (si.ssi_signo == SIGUSR1) {
      seen_usr1++;
    } else if (si.ssi_signo == SIGUSR2) {
      seen_usr2++;
    } else {
      require(0, "unexpected signal number");
    }
  }
  require(seen_usr1 == 1 && seen_usr2 == 1, "saw both SIGUSR1 and SIGUSR2");
  require(read(sfd, &si, sizeof(si)) == -1 && errno == EAGAIN,
          "final drained EAGAIN");

  require(close(sfd) == 0, "close sfd");
  require(sigprocmask(SIG_SETMASK, &old_mask, NULL) == 0,
          "sigprocmask restore");

  printf("SIGNALFD_MASK_ALL_OK\n");
  return 0;
}
