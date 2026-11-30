#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "unix-dgram-ancillary-runtime: %s (errno=%d: %s)\n", what,
          errno, strerror(errno));
  exit(1);
}

static void verify_peercred(int fd, const char *label) {
  struct ucred cred;
  socklen_t len = sizeof(cred);
  memset(&cred, 0, sizeof(cred));
  require(getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) == 0, label);
  require(len == sizeof(cred), "SO_PEERCRED size");
  require(cred.pid == getpid(), "SO_PEERCRED pid");
  require(cred.uid == getuid(), "SO_PEERCRED uid");
  require(cred.gid == getgid(), "SO_PEERCRED gid");
}

static void test_seqpacket(void) {
  int sv[2] = {-1, -1};
  require(socketpair(AF_UNIX, SOCK_SEQPACKET | SOCK_NONBLOCK | SOCK_CLOEXEC, 0,
                     sv) == 0,
          "socketpair SOCK_SEQPACKET");
  require((fcntl(sv[0], F_GETFD) & FD_CLOEXEC) != 0, "seq sv[0] cloexec");
  require((fcntl(sv[1], F_GETFL) & O_NONBLOCK) != 0, "seq sv[1] nonblock");
  verify_peercred(sv[0], "seq SO_PEERCRED");

  char part1[] = "seq-head:";
  char part2[] = "tail-01";
  struct iovec siov[2] = {
      {.iov_base = part1, .iov_len = sizeof(part1) - 1},
      {.iov_base = part2, .iov_len = sizeof(part2) - 1},
  };
  struct msghdr smsg;
  memset(&smsg, 0, sizeof(smsg));
  smsg.msg_iov = siov;
  smsg.msg_iovlen = 2;

  const ssize_t total = (ssize_t)(siov[0].iov_len + siov[1].iov_len);
  require(sendmsg(sv[0], &smsg, 0) == total, "seq sendmsg iovec");

  char r1[16];
  char r2[16];
  struct iovec riov[2] = {
      {.iov_base = r1, .iov_len = siov[0].iov_len},
      {.iov_base = r2, .iov_len = siov[1].iov_len},
  };
  struct msghdr rmsg;
  memset(&rmsg, 0, sizeof(rmsg));
  rmsg.msg_iov = riov;
  rmsg.msg_iovlen = 2;

  memset(r1, 0, sizeof(r1));
  memset(r2, 0, sizeof(r2));
  require(recvmsg(sv[1], &rmsg, MSG_PEEK) == total, "seq recvmsg MSG_PEEK");
  require(memcmp(r1, part1, siov[0].iov_len) == 0 &&
              memcmp(r2, part2, siov[1].iov_len) == 0,
          "seq MSG_PEEK data");

  memset(r1, 0, sizeof(r1));
  memset(r2, 0, sizeof(r2));
  require(recvmsg(sv[1], &rmsg, 0) == total, "seq recvmsg consume");
  require(memcmp(r1, part1, siov[0].iov_len) == 0 &&
              memcmp(r2, part2, siov[1].iov_len) == 0,
          "seq consumed data");
  require(recvmsg(sv[1], &rmsg, 0) == -1 && errno == EAGAIN,
          "seq empty EAGAIN");

  require(close(sv[0]) == 0 && close(sv[1]) == 0, "close seq socketpair");
}

static void test_dgram_ancillary(void) {
  int sv[2] = {-1, -1};
  require(socketpair(AF_UNIX, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0,
                     sv) == 0,
          "socketpair SOCK_DGRAM");
  require((fcntl(sv[0], F_GETFD) & FD_CLOEXEC) != 0, "dgram sv[0] cloexec");
  require((fcntl(sv[1], F_GETFL) & O_NONBLOCK) != 0, "dgram sv[1] nonblock");
  verify_peercred(sv[1], "dgram SO_PEERCRED");

  char tmpl[] = "/tmp/unix-dgram-XXXXXX";
  int src_fd = mkstemp(tmpl);
  require(src_fd >= 0, "mkstemp");
  require(unlink(tmpl) == 0, "unlink temp");
  const char fd_msg[] = "dgram-fd-payload";
  require(write(src_fd, fd_msg, sizeof(fd_msg) - 1) ==
              (ssize_t)(sizeof(fd_msg) - 1),
          "write temp fd");

  char d1[] = "dg-a:";
  char d2[] = "dg-b";
  struct iovec siov[2] = {
      {.iov_base = d1, .iov_len = sizeof(d1) - 1},
      {.iov_base = d2, .iov_len = sizeof(d2) - 1},
  };
  union {
    char buf[CMSG_SPACE(sizeof(int))];
    struct cmsghdr align;
  } sctrl;
  memset(&sctrl, 0, sizeof(sctrl));

  struct msghdr smsg;
  memset(&smsg, 0, sizeof(smsg));
  smsg.msg_iov = siov;
  smsg.msg_iovlen = 2;
  smsg.msg_control = sctrl.buf;
  smsg.msg_controllen = sizeof(sctrl.buf);
  struct cmsghdr *scmsg = CMSG_FIRSTHDR(&smsg);
  require(scmsg != NULL, "dgram send CMSG_FIRSTHDR");
  scmsg->cmsg_level = SOL_SOCKET;
  scmsg->cmsg_type = SCM_RIGHTS;
  scmsg->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(scmsg), &src_fd, sizeof(int));

  const ssize_t total = (ssize_t)(siov[0].iov_len + siov[1].iov_len);
  require(sendmsg(sv[0], &smsg, 0) == total, "dgram sendmsg SCM_RIGHTS");
  require(close(src_fd) == 0, "close original src_fd");

  struct sockaddr_un sname;
  socklen_t slen = sizeof(sname);
  memset(&sname, 0, sizeof(sname));
  require(getsockname(sv[0], (struct sockaddr *)&sname, &slen) == 0 &&
              sname.sun_family == AF_UNIX,
          "dgram getsockname AF_UNIX");
  struct sockaddr_un pname;
  socklen_t plen = sizeof(pname);
  memset(&pname, 0, sizeof(pname));
  require(getpeername(sv[1], (struct sockaddr *)&pname, &plen) == 0 &&
              pname.sun_family == AF_UNIX,
          "dgram getpeername AF_UNIX");

  int avail = -1;
  require(ioctl(sv[1], FIONREAD, &avail) == 0 && avail == (int)total,
          "dgram FIONREAD matches pending datagram");

  char p1[16];
  char p2[16];
  struct iovec piov[2] = {
      {.iov_base = p1, .iov_len = siov[0].iov_len},
      {.iov_base = p2, .iov_len = siov[1].iov_len},
  };
  struct msghdr pmsg;
  memset(&pmsg, 0, sizeof(pmsg));
  pmsg.msg_iov = piov;
  pmsg.msg_iovlen = 2;
  memset(p1, 0, sizeof(p1));
  memset(p2, 0, sizeof(p2));
  require(recvmsg(sv[1], &pmsg, MSG_PEEK) == total, "dgram recvmsg MSG_PEEK");
  require(memcmp(p1, d1, siov[0].iov_len) == 0 &&
              memcmp(p2, d2, siov[1].iov_len) == 0,
          "dgram MSG_PEEK data");

  union {
    char buf[CMSG_SPACE(sizeof(int))];
    struct cmsghdr align;
  } rctrl;
  memset(&rctrl, 0, sizeof(rctrl));
  struct msghdr rmsg;
  memset(&rmsg, 0, sizeof(rmsg));
  rmsg.msg_iov = piov;
  rmsg.msg_iovlen = 2;
  rmsg.msg_control = rctrl.buf;
  rmsg.msg_controllen = sizeof(rctrl.buf);

  memset(p1, 0, sizeof(p1));
  memset(p2, 0, sizeof(p2));
  require(recvmsg(sv[1], &rmsg, MSG_CMSG_CLOEXEC) == total,
          "dgram recvmsg consume");
  struct cmsghdr *rcmsg = CMSG_FIRSTHDR(&rmsg);
  require(rcmsg != NULL && rcmsg->cmsg_level == SOL_SOCKET &&
              rcmsg->cmsg_type == SCM_RIGHTS,
          "dgram recv SCM_RIGHTS");
  int recv_fd = -1;
  memcpy(&recv_fd, CMSG_DATA(rcmsg), sizeof(int));
  require(recv_fd >= 0, "dgram recv_fd valid");
  require((fcntl(recv_fd, F_GETFD) & FD_CLOEXEC) != 0,
          "dgram recv_fd cloexec");

  char fd_buf[32];
  memset(fd_buf, 0, sizeof(fd_buf));
  require(lseek(recv_fd, 0, SEEK_SET) == 0, "lseek recv_fd");
  require(read(recv_fd, fd_buf, sizeof(fd_msg) - 1) ==
              (ssize_t)(sizeof(fd_msg) - 1),
          "read recv_fd");
  require(memcmp(fd_buf, fd_msg, sizeof(fd_msg) - 1) == 0,
          "recv_fd payload matches");

  require(close(recv_fd) == 0, "close recv_fd");

  avail = -1;
  require(ioctl(sv[1], FIONREAD, &avail) == 0 && avail == 0,
          "dgram FIONREAD == 0 after drain");
  require(shutdown(sv[0], SHUT_WR) == 0, "dgram shutdown SHUT_WR");
  char post_shut = 'x';
  require(send(sv[0], &post_shut, 1, MSG_NOSIGNAL) == -1 && errno == EPIPE,
          "dgram send after SHUT_WR returns EPIPE");

  require(close(sv[0]) == 0 && close(sv[1]) == 0, "close dgram socketpair");
}

int main(void) {
  test_seqpacket();
  test_dgram_ancillary();
  printf("UNIX_DGRAM_ANCILLARY_ALL_OK\n");
  return 0;
}
