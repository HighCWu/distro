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
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int fail_errno(const char *msg) {
  fprintf(stderr, "FAIL: %s: %s (errno=%d)\n", msg, strerror(errno), errno);
  return 1;
}

static int run_child(const char *sock_s, const char *ino_s, const char *dev_s) {
  int sock = (int)strtol(sock_s, NULL, 10);
  unsigned long long exp_ino = strtoull(ino_s, NULL, 10);
  unsigned long long exp_dev = strtoull(dev_s, NULL, 10);
  char rtag = 0;
  char cbuf[CMSG_SPACE(sizeof(int) * 2)];
  struct iovec iov;
  struct msghdr msg;
  struct cmsghdr *cmsg;
  int fds[2] = { -1, -1 };
  struct stat st;
  char pbuf[32];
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

  if (fstat(fds[0], &st) != 0 ||
      (unsigned long long)st.st_ino != exp_ino ||
      (unsigned long long)st.st_dev != exp_dev)
    return 13;

  memset(pbuf, 0, sizeof(pbuf));
  if (pread(fds[0], pbuf, 20, 0) != 20 ||
      memcmp(pbuf, "PARENT_MEMFD_PATTERN", 20) != 0)
    return 14;

  /* Optional MAP_SHARED probe: succeeds on MMU hosts, EINVAL/ENODEV on nommu. */
  map = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fds[0], 0);
  if (map != MAP_FAILED) {
    if (memcmp(map, "PARENT_MEMFD_PATTERN", 20) != 0)
      return 15;
    memcpy(map + 256, "CHILD_ACK_OK", 12);
    if (munmap(map, 4096) != 0)
      return 16;
  } else if (errno != EINVAL && errno != ENODEV) {
    return 17;
  }

  if (pwrite(fds[0], "CHILD_ACK_OK", 12, 256) != 12)
    return 18;

  if (write(fds[1], &one, sizeof(one)) != (ssize_t)sizeof(one))
    return 19;

  if (close(fds[0]) != 0 || close(fds[1]) != 0 || close(sock) != 0)
    return 20;
  return 0;
}

int main(int argc, char **argv) {
  const char *exe = (argc > 0 && argv[0]) ? argv[0] :
                    "/bin/memfd-unix-scm-rights-epoll-runtime";
  int mfd, efd, epfd, sv[2], rc, st = 0;
  struct stat mfd_st;
  char *map;
  char sock_s[16], ino_s[32], dev_s[32];
  pid_t pid = -1;
  char tag = 'G';
  char cbuf[CMSG_SPACE(sizeof(int) * 2)];
  struct iovec iov;
  struct msghdr msg;
  struct cmsghdr *cmsg;
  int send_fds[2];
  struct epoll_event ev, out_ev;
  uint64_t val = 0;
  char ack_buf[16];

  if (argc >= 5 && strcmp(argv[1], "--child") == 0)
    return run_child(argv[2], argv[3], argv[4]);

  mfd = memfd_create("shm-scm-epoll", MFD_CLOEXEC);
  if (mfd < 0)
    return fail_errno("memfd_create");
  if (ftruncate(mfd, 4096) != 0)
    return fail_errno("ftruncate(memfd)");
  if (pwrite(mfd, "PARENT_MEMFD_PATTERN", 20, 0) != 20)
    return fail_errno("pwrite(memfd)");
  if (fstat(mfd, &mfd_st) != 0)
    return fail_errno("fstat(memfd)");

  /* Optional MAP_SHARED probe on parent side as well. */
  map = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, mfd, 0);
  if (map == MAP_FAILED && errno != EINVAL && errno != ENODEV)
    return fail_errno("mmap(memfd)");

  efd = eventfd(0, EFD_NONBLOCK | EFD_CLOEXEC);
  if (efd < 0)
    return fail_errno("eventfd");

  if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) != 0)
    return fail_errno("socketpair");
  if (fcntl(sv[0], F_SETFD, (unsigned long)FD_CLOEXEC) != 0)
    return fail_errno("fcntl(sv[0], FD_CLOEXEC)");

  snprintf(sock_s, sizeof(sock_s), "%d", sv[1]);
  snprintf(ino_s, sizeof(ino_s), "%llu", (unsigned long long)mfd_st.st_ino);
  snprintf(dev_s, sizeof(dev_s), "%llu", (unsigned long long)mfd_st.st_dev);
  {
    char *child_argv[] = { (char *)exe, (char *)"--child", sock_s, ino_s,
                           dev_s, NULL };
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

  memset(ack_buf, 0, sizeof(ack_buf));
  if (pread(mfd, ack_buf, 12, 256) != 12 ||
      memcmp(ack_buf, "CHILD_ACK_OK", 12) != 0) {
    fprintf(stderr, "FAIL: child ack missing in memfd pread\n");
    return 1;
  }

  if (map != MAP_FAILED) {
    if (memcmp(map + 256, "CHILD_ACK_OK", 12) != 0) {
      fprintf(stderr, "FAIL: child ack missing in memfd mmap\n");
      return 1;
    }
    if (munmap(map, 4096) != 0)
      return fail_errno("munmap");
  }

  while (waitpid(pid, &st, 0) == -1 && errno == EINTR)
    ;
  if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) {
    fprintf(stderr, "FAIL: child exited abnormally (status=0x%x)\n", st);
    return 1;
  }

  if (close(epfd) != 0 || close(efd) != 0 || close(mfd) != 0 ||
      close(sv[0]) != 0 || close(sv[1]) != 0)
    return fail_errno("close");

  printf("MEMFD_SCM_RIGHTS_EPOLL_ALL_OK\n");
  return 0;
}
