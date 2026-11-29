#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int fail_errno(const char *msg) {
  fprintf(stderr, "FAIL: %s: %s (errno=%d)\n", msg, strerror(errno), errno);
  return 1;
}

static int run_child(const char *sock_s) {
  int sock = (int)strtol(sock_s, NULL, 10);
  char rtag = 0;
  char cbuf[CMSG_SPACE(sizeof(int) * 2)];
  struct iovec iov;
  struct msghdr msg;
  struct cmsghdr *cmsg;
  int fds[2] = { -1, -1 };
  char *map;
  uint64_t one = 1;

  memset(&msg, 0, sizeof(msg));
  memset(cbuf, 0, sizeof(cbuf));
  iov.iov_base = &rtag;
  iov.iov_len = 1;
  msg.msg_iov = &iov;
  msg.msg_iovlen = 1;
  msg.msg_control = cbuf;
  msg.msg_controllen = sizeof(cbuf);

  if (recvmsg(sock, &msg, 0) != 1 || rtag != 'G')
    return 10;

  cmsg = CMSG_FIRSTHDR(&msg);
  if (!cmsg || cmsg->cmsg_level != SOL_SOCKET ||
      cmsg->cmsg_type != SCM_RIGHTS ||
      cmsg->cmsg_len < CMSG_LEN(sizeof(int) * 2))
    return 11;

  memcpy(fds, CMSG_DATA(cmsg), sizeof(fds));
  if (fds[0] < 0 || fds[1] < 0)
    return 12;

  map = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fds[0], 0);
  if (map == MAP_FAILED)
    return 13;

  if (memcmp(map, "PARENT_MEMFD_PATTERN", 20) != 0)
    return 14;

  memcpy(map + 256, "CHILD_ACK_OK", 12);
  if (munmap(map, 4096) != 0)
    return 15;

  if (write(fds[1], &one, sizeof(one)) != (ssize_t)sizeof(one))
    return 16;

  if (close(fds[0]) != 0 || close(fds[1]) != 0 || close(sock) != 0)
    return 17;
  return 0;
}

int main(int argc, char **argv) {
  const char *exe = (argc > 0 && argv[0]) ? argv[0] :
                    "/bin/memfd-unix-scm-rights-epoll-runtime";
  int mfd, efd, epfd, sv[2], rc, st = 0;
  char *map;
  char sock_s[16];
  pid_t pid = -1;
  char tag = 'G';
  char cbuf[CMSG_SPACE(sizeof(int) * 2)];
  struct iovec iov;
  struct msghdr msg;
  struct cmsghdr *cmsg;
  int send_fds[2];
  struct epoll_event ev, out_ev;
  uint64_t val = 0;

  if (argc >= 3 && strcmp(argv[1], "--child") == 0)
    return run_child(argv[2]);

  mfd = memfd_create("shm-scm-epoll", MFD_CLOEXEC);
  if (mfd < 0)
    return fail_errno("memfd_create");
  if (ftruncate(mfd, 4096) != 0)
    return fail_errno("ftruncate(memfd)");

  map = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, mfd, 0);
  if (map == MAP_FAILED)
    return fail_errno("mmap(memfd)");
  memset(map, 0, 4096);
  memcpy(map, "PARENT_MEMFD_PATTERN", 20);

  efd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
  if (efd < 0)
    return fail_errno("eventfd");

  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0)
    return fail_errno("socketpair");
  if (fcntl(sv[0], F_SETFD, (unsigned long)FD_CLOEXEC) != 0)
    return fail_errno("fcntl(sv[0], FD_CLOEXEC)");

  snprintf(sock_s, sizeof(sock_s), "%d", sv[1]);
  {
    char *child_argv[] = { (char *)exe, (char *)"--child", sock_s, NULL };
    rc = posix_spawn(&pid, exe, NULL, NULL, child_argv, environ);
    if (rc != 0) {
      errno = rc;
      return fail_errno("posix_spawn");
    }
  }

  send_fds[0] = mfd;
  send_fds[1] = efd;
  memset(&msg, 0, sizeof(msg));
  memset(cbuf, 0, sizeof(cbuf));
  iov.iov_base = &tag;
  iov.iov_len = 1;
  msg.msg_iov = &iov;
  msg.msg_iovlen = 1;
  msg.msg_control = cbuf;
  msg.msg_controllen = sizeof(cbuf);

  cmsg = CMSG_FIRSTHDR(&msg);
  cmsg->cmsg_level = SOL_SOCKET;
  cmsg->cmsg_type = SCM_RIGHTS;
  cmsg->cmsg_len = CMSG_LEN(sizeof(send_fds));
  memcpy(CMSG_DATA(cmsg), send_fds, sizeof(send_fds));
  msg.msg_controllen = cmsg->cmsg_len;

  if (sendmsg(sv[0], &msg, 0) != 1)
    return fail_errno("sendmsg(SCM_RIGHTS)");

  epfd = epoll_create1(EPOLL_CLOEXEC);
  if (epfd < 0)
    return fail_errno("epoll_create1");
  memset(&ev, 0, sizeof(ev));
  ev.events = EPOLLIN;
  ev.data.fd = efd;
  if (epoll_ctl(epfd, EPOLL_CTL_ADD, efd, &ev) != 0)
    return fail_errno("epoll_ctl(ADD efd)");

  do {
    rc = epoll_wait(epfd, &out_ev, 1, 2000);
  } while (rc == -1 && errno == EINTR);
  if (rc != 1 || out_ev.data.fd != efd || (out_ev.events & EPOLLIN) == 0) {
    fprintf(stderr, "FAIL: epoll_wait rc=%d events=0x%x (errno=%d)\n",
            rc, out_ev.events, errno);
    return 1;
  }

  if (read(efd, &val, sizeof(val)) != (ssize_t)sizeof(val) || val != 1) {
    fprintf(stderr, "FAIL: read(efd) got %llu\n", (unsigned long long)val);
    return 1;
  }

  if (memcmp(map + 256, "CHILD_ACK_OK", 12) != 0) {
    fprintf(stderr, "FAIL: child ack missing in memfd\n");
    return 1;
  }

  while (waitpid(pid, &st, 0) == -1 && errno == EINTR)
    ;
  if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) {
    fprintf(stderr, "FAIL: child exited abnormally (status=0x%x)\n", st);
    return 1;
  }

  if (munmap(map, 4096) != 0)
    return fail_errno("munmap");
  if (close(epfd) != 0 || close(efd) != 0 || close(mfd) != 0 ||
      close(sv[0]) != 0 || close(sv[1]) != 0)
    return fail_errno("close");

  printf("MEMFD_SCM_RIGHTS_EPOLL_ALL_OK\n");
  return 0;
}
