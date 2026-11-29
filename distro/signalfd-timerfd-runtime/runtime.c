#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/signalfd.h>
#include <sys/timerfd.h>
#include <time.h>
#include <unistd.h>

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "signalfd-timerfd-runtime: %s (errno=%d: %s)\n", what,
          errno, strerror(errno));
  exit(1);
}

static void *signal_sender_thread(void *arg) {
  (void)arg;
  struct timespec delay = {.tv_sec = 0, .tv_nsec = 15000000L};
  nanosleep(&delay, NULL);
  require(kill(getpid(), SIGUSR2) == 0, "thread kill SIGUSR2");
  return NULL;
}

static void wait_for_tag(int epfd, uint64_t expected_tag) {
  for (;;) {
    struct epoll_event ev;
    int n = epoll_wait(epfd, &ev, 1, 2000);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    require(n == 1, "epoll_wait returned 1 event");
    require((ev.events & EPOLLIN) != 0, "epoll event has EPOLLIN");
    if (ev.data.u64 == expected_tag) {
      return;
    }
  }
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

  struct signalfd_siginfo si;
  ssize_t sr = read(sfd, &si, sizeof(si));
  require(sr == -1 && errno == EAGAIN, "sfd initial EAGAIN");

  int tfd = timerfd_create(CLOCK_MONOTONIC, TFD_NONBLOCK | TFD_CLOEXEC);
  require(tfd >= 0, "timerfd_create");
  require((fcntl(tfd, F_GETFD) & FD_CLOEXEC) != 0, "tfd cloexec");

  uint64_t expirations = 0;
  ssize_t tr = read(tfd, &expirations, sizeof(expirations));
  require(tr == -1 && errno == EAGAIN, "tfd initial EAGAIN");

  int epfd = epoll_create1(EPOLL_CLOEXEC);
  require(epfd >= 0, "epoll_create1");

  struct epoll_event ev_sfd = {.events = EPOLLIN, .data = {.u64 = 1U}};
  struct epoll_event ev_tfd = {.events = EPOLLIN, .data = {.u64 = 2U}};
  require(epoll_ctl(epfd, EPOLL_CTL_ADD, sfd, &ev_sfd) == 0, "epoll add sfd");
  require(epoll_ctl(epfd, EPOLL_CTL_ADD, tfd, &ev_tfd) == 0, "epoll add tfd");

  require(kill(getpid(), SIGUSR1) == 0, "kill SIGUSR1");
  wait_for_tag(epfd, 1U);
  sr = read(sfd, &si, sizeof(si));
  require(sr == (ssize_t)sizeof(si), "read SIGUSR1 siginfo");
  require(si.ssi_signo == SIGUSR1, "si.ssi_signo == SIGUSR1");
  require(si.ssi_pid == (uint32_t)getpid(), "si.ssi_pid == getpid()");
  sr = read(sfd, &si, sizeof(si));
  require(sr == -1 && errno == EAGAIN, "sfd drained EAGAIN");

  struct itimerspec arm = {
      .it_interval = {.tv_sec = 0, .tv_nsec = 0},
      .it_value = {.tv_sec = 0, .tv_nsec = 15000000L},
  };
  struct itimerspec cur;
  require(timerfd_settime(tfd, 0, &arm, NULL) == 0, "timerfd_settime");
  require(timerfd_gettime(tfd, &cur) == 0, "timerfd_gettime");

  wait_for_tag(epfd, 2U);
  expirations = 0;
  tr = read(tfd, &expirations, sizeof(expirations));
  require(tr == (ssize_t)sizeof(expirations), "read timerfd");
  require(expirations >= 1U, "timerfd expirations >= 1");
  tr = read(tfd, &expirations, sizeof(expirations));
  require(tr == -1 && errno == EAGAIN, "tfd drained EAGAIN");

  pthread_t th;
  require(pthread_create(&th, NULL, signal_sender_thread, NULL) == 0,
          "pthread_create sender");
  wait_for_tag(epfd, 1U);
  sr = read(sfd, &si, sizeof(si));
  require(sr == (ssize_t)sizeof(si), "read SIGUSR2 siginfo");
  require(si.ssi_signo == SIGUSR2, "si.ssi_signo == SIGUSR2");
  require(pthread_join(th, NULL) == 0, "pthread_join sender");

  require(close(epfd) == 0, "close epfd");
  require(close(tfd) == 0, "close tfd");
  require(close(sfd) == 0, "close sfd");
  require(sigprocmask(SIG_SETMASK, &old_mask, NULL) == 0,
          "sigprocmask restore");

  printf("SIGNALFD_TIMERFD_ALL_OK\n");
  return 0;
}
