#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "mremap-shared-file-runtime: %s (errno=%d: %s)\n", what,
          errno, strerror(errno));
  exit(1);
}

static void send_byte(int fd, char ch) {
  for (;;) {
    ssize_t n = send(fd, &ch, 1, 0);
    if (n == 1) {
      return;
    }
    require(n == -1 && errno == EINTR, "send sync byte");
  }
}

static char recv_byte(int fd) {
  char ch = 0;
  for (;;) {
    ssize_t n = recv(fd, &ch, 1, 0);
    if (n == 1) {
      return ch;
    }
    require(n == -1 && errno == EINTR, "recv sync byte");
  }
}

static void send_fd(int sock, int fd_to_send) {
  char tag = 'M';
  struct iovec iov = {.iov_base = &tag, .iov_len = 1};
  union {
    char buf[CMSG_SPACE(sizeof(int))];
    struct cmsghdr align;
  } ctrl;
  memset(&ctrl, 0, sizeof(ctrl));

  struct msghdr msg;
  memset(&msg, 0, sizeof(msg));
  msg.msg_iov = &iov;
  msg.msg_iovlen = 1;
  msg.msg_control = ctrl.buf;
  msg.msg_controllen = sizeof(ctrl.buf);

  struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
  require(cmsg != NULL, "send_fd CMSG_FIRSTHDR");
  cmsg->cmsg_level = SOL_SOCKET;
  cmsg->cmsg_type = SCM_RIGHTS;
  cmsg->cmsg_len = CMSG_LEN(sizeof(int));
  memcpy(CMSG_DATA(cmsg), &fd_to_send, sizeof(int));

  require(sendmsg(sock, &msg, 0) == 1, "sendmsg SCM_RIGHTS");
}

static int recv_fd(int sock) {
  char tag = 0;
  struct iovec iov = {.iov_base = &tag, .iov_len = 1};
  union {
    char buf[CMSG_SPACE(sizeof(int))];
    struct cmsghdr align;
  } ctrl;
  memset(&ctrl, 0, sizeof(ctrl));

  struct msghdr msg;
  memset(&msg, 0, sizeof(msg));
  msg.msg_iov = &iov;
  msg.msg_iovlen = 1;
  msg.msg_control = ctrl.buf;
  msg.msg_controllen = sizeof(ctrl.buf);

  require(recvmsg(sock, &msg, MSG_CMSG_CLOEXEC) == 1, "recvmsg SCM_RIGHTS");
  require(tag == 'M', "recvmsg tag");

  struct cmsghdr *cmsg = CMSG_FIRSTHDR(&msg);
  require(cmsg != NULL && cmsg->cmsg_level == SOL_SOCKET &&
              cmsg->cmsg_type == SCM_RIGHTS,
          "recv_fd SCM_RIGHTS header");
  int fd = -1;
  memcpy(&fd, CMSG_DATA(cmsg), sizeof(int));
  require(fd >= 0, "recv_fd valid");
  return fd;
}

static int run_child(int sock_fd) {
  const size_t page_sz = 4096;
  const size_t full_sz = 8192;
  const size_t p1_idx = page_sz / sizeof(uint32_t);
  int shm_fd = recv_fd(sock_fd);

  void *c1 = mmap(NULL, page_sz, PROT_READ | PROT_WRITE, MAP_SHARED, shm_fd, 0);
  require(c1 != MAP_FAILED, "child initial mmap");
  void *c2 = mremap(c1, page_sz, full_sz, MREMAP_MAYMOVE);
  require(c2 != MAP_FAILED, "child mremap expand");
  volatile uint32_t *words = (volatile uint32_t *)c2;

  require(recv_byte(sock_fd) == 'A', "child recv ping");
  require(__atomic_load_n(&words[0], __ATOMIC_ACQUIRE) == 0x22334455U,
          "child sees page 0 sentinel");
  require(__atomic_load_n(&words[p1_idx], __ATOMIC_ACQUIRE) == 0xCAFE0001U,
          "child sees parent mremap page 1 write");

  __atomic_store_n(&words[1], 0x55667788U, __ATOMIC_RELEASE);
  __atomic_store_n(&words[p1_idx + 1], 0xBEEF0002U, __ATOMIC_RELEASE);
  send_byte(sock_fd, 'B');

  require(munmap(c2, full_sz) == 0, "child munmap");
  require(close(shm_fd) == 0 && close(sock_fd) == 0, "child close fds");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 3 && strcmp(argv[1], "--child") == 0) {
    return run_child(atoi(argv[2]));
  }

  char tmpl[] = "/tmp/mremap-shm-XXXXXX";
  int shm_fd = mkstemp(tmpl);
  require(shm_fd >= 0, "mkstemp");
  require(unlink(tmpl) == 0, "unlink temp file");

  const size_t page_sz = 4096;
  const size_t full_sz = 8192;
  const size_t p1_idx = page_sz / sizeof(uint32_t);
  require(ftruncate(shm_fd, (off_t)full_sz) == 0, "ftruncate 8192");

  void *p1 = mmap(NULL, page_sz, PROT_READ | PROT_WRITE, MAP_SHARED, shm_fd, 0);
  require(p1 != MAP_FAILED, "parent initial mmap");
  volatile uint32_t *w1 = (volatile uint32_t *)p1;
  __atomic_store_n(&w1[0], 0x22334455U, __ATOMIC_RELEASE);

  void *p2 = mremap(p1, page_sz, full_sz, MREMAP_MAYMOVE);
  require(p2 != MAP_FAILED, "parent mremap expand");
  volatile uint32_t *words = (volatile uint32_t *)p2;
  require(__atomic_load_n(&words[0], __ATOMIC_ACQUIRE) == 0x22334455U,
          "mremap preserved page 0 data");

  int sv[2] = {-1, -1};
  require(socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0, "socketpair");
  require(fcntl(sv[0], F_SETFD, FD_CLOEXEC) == 0, "sv[0] cloexec");

  char fd_arg[16];
  snprintf(fd_arg, sizeof(fd_arg), "%d", sv[1]);

  posix_spawn_file_actions_t fa;
  require(posix_spawn_file_actions_init(&fa) == 0, "file_actions_init");
  require(posix_spawn_file_actions_addclose(&fa, shm_fd) == 0,
          "file_actions_addclose shm_fd");

  char self_exe[] = "/proc/self/exe";
  char child_flag[] = "--child";
  char *child_argv[] = {self_exe, child_flag, fd_arg, NULL};

  pid_t pid = -1;
  int rc = posix_spawn(&pid, "/proc/self/exe", &fa, NULL, child_argv, environ);
  if (rc != 0 && argc > 0 && argv[0] != NULL) {
    rc = posix_spawn(&pid, argv[0], &fa, NULL, child_argv, environ);
  }
  require(rc == 0, "posix_spawn child");
  require(posix_spawn_file_actions_destroy(&fa) == 0, "file_actions_destroy");
  require(close(sv[1]) == 0, "parent close sv[1]");

  send_fd(sv[0], shm_fd);

  __atomic_store_n(&words[p1_idx], 0xCAFE0001U, __ATOMIC_RELEASE);
  send_byte(sv[0], 'A');

  require(recv_byte(sv[0]) == 'B', "parent recv pong");
  require(__atomic_load_n(&words[1], __ATOMIC_ACQUIRE) == 0x55667788U,
          "parent sees child page 0 write");
  require(__atomic_load_n(&words[p1_idx + 1], __ATOMIC_ACQUIRE) == 0xBEEF0002U,
          "parent sees child page 1 write");

  uint32_t file_val = 0;
  require(pread(shm_fd, &file_val, sizeof(file_val), (off_t)(page_sz + 4)) ==
              (ssize_t)sizeof(file_val),
          "pread page 1");
  require(file_val == 0xBEEF0002U, "pread matches mremap page 1 write");

  int status = 0;
  require(waitpid(pid, &status, 0) == pid, "waitpid child");
  require(WIFEXITED(status) && WEXITSTATUS(status) == 0, "child exited 0");

  require(munmap(p2, full_sz) == 0, "parent munmap");
  require(close(sv[0]) == 0 && close(shm_fd) == 0, "parent close fds");

  printf("MREMAP_SHARED_FILE_ALL_OK\n");
  return 0;
}
