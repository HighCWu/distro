#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "unix-scm-rights-runtime: %s (errno=%d: %s)\n", what, errno,
          strerror(errno));
  exit(1);
}

static void read_exact(int fd, char *buf, size_t len, const char *what) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = read(fd, buf + off, len - off);
    require(n > 0, what);
    off += (size_t)n;
  }
}

int main(void) {
  int sv[2] = {-1, -1};
  require(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv) == 0,
          "socketpair AF_UNIX SOCK_CLOEXEC");
  require((fcntl(sv[0], F_GETFD) & FD_CLOEXEC) != 0, "sv[0] cloexec");
  require((fcntl(sv[1], F_GETFD) & FD_CLOEXEC) != 0, "sv[1] cloexec");

  struct ucred cred;
  socklen_t cred_len = sizeof(cred);
  memset(&cred, 0, sizeof(cred));
  require(getsockopt(sv[0], SOL_SOCKET, SO_PEERCRED, &cred, &cred_len) == 0,
          "getsockopt SO_PEERCRED");
  require(cred_len == sizeof(cred), "SO_PEERCRED length");
  require(cred.pid == getpid(), "SO_PEERCRED pid");
  require(cred.uid == getuid(), "SO_PEERCRED uid");
  require(cred.gid == getgid(), "SO_PEERCRED gid");

  char tmpl[] = "/tmp/unix-scm-XXXXXX";
  int src_fd = mkstemp(tmpl);
  require(src_fd >= 0, "mkstemp");
  require(unlink(tmpl) == 0, "unlink temp file");

  const char payload[] = "unix-scm-rights-payload-0123456789";
  const size_t payload_len = sizeof(payload) - 1;
  require(write(src_fd, payload, payload_len) == (ssize_t)payload_len,
          "write temp payload");

  char send_tag[4] = {'P', 'A', 'S', 'S'};
  struct iovec send_iov = {.iov_base = send_tag, .iov_len = sizeof(send_tag)};
  union {
    char buf[CMSG_SPACE(sizeof(int))];
    struct cmsghdr align;
  } send_ctrl;
  memset(&send_ctrl, 0, sizeof(send_ctrl));

  struct msghdr smsg;
  memset(&smsg, 0, sizeof(smsg));
  smsg.msg_iov = &send_iov;
  smsg.msg_iovlen = 1;
  smsg.msg_control = send_ctrl.buf;
  smsg.msg_controllen = sizeof(send_ctrl.buf);

  struct cmsghdr *cmsg = CMSG_FIRSTHDR(&smsg);
  require(cmsg != NULL, "send CMSG_FIRSTHDR");
  cmsg->cmsg_level = SOL_SOCKET;
  cmsg->cmsg_type = SCM_RIGHTS;
  cmsg->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(cmsg), &src_fd, sizeof(int));

  require(sendmsg(sv[0], &smsg, 0) == (ssize_t)sizeof(send_tag), "sendmsg");
  require(close(src_fd) == 0, "close original src_fd");

  char recv_tag[4] = {0, 0, 0, 0};
  struct iovec recv_iov = {.iov_base = recv_tag, .iov_len = sizeof(recv_tag)};
  union {
    char buf[CMSG_SPACE(sizeof(int))];
    struct cmsghdr align;
  } recv_ctrl;
  memset(&recv_ctrl, 0, sizeof(recv_ctrl));

  struct msghdr rmsg;
  memset(&rmsg, 0, sizeof(rmsg));
  rmsg.msg_iov = &recv_iov;
  rmsg.msg_iovlen = 1;
  rmsg.msg_control = recv_ctrl.buf;
  rmsg.msg_controllen = sizeof(recv_ctrl.buf);

  ssize_t rlen = recvmsg(sv[1], &rmsg, MSG_CMSG_CLOEXEC);
  require(rlen == (ssize_t)sizeof(recv_tag), "recvmsg");
  require(memcmp(recv_tag, send_tag, sizeof(recv_tag)) == 0,
          "recvmsg tag match");

  struct cmsghdr *rcmsg = CMSG_FIRSTHDR(&rmsg);
  require(rcmsg != NULL, "recv CMSG_FIRSTHDR");
  require(rcmsg->cmsg_level == SOL_SOCKET && rcmsg->cmsg_type == SCM_RIGHTS,
          "recv SCM_RIGHTS header");
  require(rcmsg->cmsg_len == CMSG_LEN(sizeof(int)), "recv SCM_RIGHTS len");

  int recv_fd = -1;
  memcpy(&recv_fd, CMSG_DATA(rcmsg), sizeof(int));
  require(recv_fd >= 0, "received fd valid");
  require((fcntl(recv_fd, F_GETFD) & FD_CLOEXEC) != 0,
          "received fd MSG_CMSG_CLOEXEC");

  struct stat st;
  require(fstat(recv_fd, &st) == 0 && (size_t)st.st_size == payload_len,
          "received fd fstat size");
  require(lseek(recv_fd, 0, SEEK_SET) == 0, "lseek recv_fd");

  char read_buf[64];
  memset(read_buf, 0, sizeof(read_buf));
  read_exact(recv_fd, read_buf, payload_len, "read from received fd");
  require(memcmp(read_buf, payload, payload_len) == 0,
          "received fd payload matches");

  require(close(recv_fd) == 0, "close recv_fd");
  require(close(sv[0]) == 0 && close(sv[1]) == 0, "close socketpair");

  printf("UNIX_SCM_RIGHTS_ALL_OK\n");
  return 0;
}
