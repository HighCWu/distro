#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/signalfd.h>
#include <unistd.h>

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "signalfd-epoll-edge-runtime: %s (errno=%d: %s)\n", what,
          errno, strerror(errno));
  exit(1);
}

int main(void) {
  sigset_t mask;
  sigset_t old_mask;
  require(sigemptyset(&mask) == 0, "sigemptyset");
  require(sigaddset(&mask, SIGUSR1) == 0, "sigaddset SIGUSR1");
  require(sigaddset(&mask, SIGUSR2) == 0, "sigaddset SIGUSR2");
  require(sigprocmask(SIG_BLOCK, &mask, &old_mask) == 0, "sigprocmask block");

  int sfd = signalfd(-1, &mask, SFD_NONBLOCK | SFD_CLOEXEC);
  require(sfd >= 0, "signalfd4 create");
  require((fcntl(sfd, F_GETFD) & FD_CLOEXEC) != 0, "sfd cloexec");
  require((fcntl(sfd, F_GETFL) & O_NONBLOCK) != 0, "sfd nonblock");

  struct signalfd_siginfo si;
  require(read(sfd, &si, sizeof(si)) == -1 && errno == EAGAIN,
          "sfd initial EAGAIN");

  int epfd = epoll_create1(EPOLL_CLOEXEC);
  require(epfd >= 0, "epoll_create1");
  require((fcntl(epfd, F_GETFD) & FD_CLOEXEC) != 0, "epfd cloexec");

  struct epoll_event ev = {
      .events = EPOLLIN | EPOLLET | EPOLLONESHOT,
      .data = {.u64 = 0x1001U},
  };
  require(epoll_ctl(epfd, EPOLL_CTL_ADD, sfd, &ev) == 0, "epoll_ctl ADD");

  require(kill(getpid(), SIGUSR1) == 0, "kill SIGUSR1 (1)");
  struct epoll_event out;
  int n = epoll_wait(epfd, &out, 1, 1000);
  require(n == 1 && (out.events & EPOLLIN) != 0, "epoll_wait first shot");
  require(out.data.u64 == 0x1001U, "first shot tag");

  require(read(sfd, &si, sizeof(si)) == (ssize_t)sizeof(si), "read SIGUSR1");
  require(si.ssi_signo == SIGUSR1, "si.ssi_signo == SIGUSR1");
  require(si.ssi_pid == (uint32_t)getpid(), "si.ssi_pid == getpid()");
  require(read(sfd, &si, sizeof(si)) == -1 && errno == EAGAIN,
          "sfd drained EAGAIN");

  require(kill(getpid(), SIGUSR2) == 0, "kill SIGUSR2 while disarmed");
  require(epoll_wait(epfd, &out, 1, 0) == 0,
          "EPOLLONESHOT disarmed until EPOLL_CTL_MOD");

  ev.data.u64 = 0x1002U;
  require(epoll_ctl(epfd, EPOLL_CTL_MOD, sfd, &ev) == 0,
          "epoll_ctl MOD re-arm");
  n = epoll_wait(epfd, &out, 1, 1000);
  require(n == 1 && (out.events & EPOLLIN) != 0, "epoll_wait re-armed shot");
  require(out.data.u64 == 0x1002U, "re-armed tag");

  require(read(sfd, &si, sizeof(si)) == (ssize_t)sizeof(si), "read SIGUSR2");
  require(si.ssi_signo == SIGUSR2, "si.ssi_signo == SIGUSR2");
  require(read(sfd, &si, sizeof(si)) == -1 && errno == EAGAIN,
          "sfd drained after SIGUSR2");
  require(epoll_wait(epfd, &out, 1, 0) == 0, "epoll_wait empty after drain");

  ev.data.u64 = 0x1003U;
  require(epoll_ctl(epfd, EPOLL_CTL_MOD, sfd, &ev) == 0,
          "epoll_ctl MOD second re-arm");
  require(kill(getpid(), SIGUSR1) == 0, "kill SIGUSR1 (2)");
  n = epoll_wait(epfd, &out, 1, 1000);
  require(n == 1 && out.data.u64 == 0x1003U, "second re-arm wakeup");
  require(read(sfd, &si, sizeof(si)) == (ssize_t)sizeof(si),
          "read SIGUSR1 (2)");
  require(si.ssi_signo == SIGUSR1, "si.ssi_signo == SIGUSR1 (2)");

  require(epoll_ctl(epfd, EPOLL_CTL_DEL, sfd, NULL) == 0, "epoll_ctl DEL");
  require(close(epfd) == 0, "close epfd");
  require(close(sfd) == 0, "close sfd");
  require(sigprocmask(SIG_SETMASK, &old_mask, NULL) == 0,
          "sigprocmask restore");

  printf("SIGNALFD_EPOLL_EDGE_ALL_OK\n");
  return 0;
}
