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
  fprintf(stderr, "shm-cross-proc-ipc-runtime: %s (errno=%d: %s)\n", what,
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
  char tag = 'F';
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
  require(tag == 'F', "recvmsg tag");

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
  const size_t map_size = 4096;
  const size_t idx_308 = 0x308U / sizeof(uint32_t);
  int shm_fd = recv_fd(sock_fd);

  void *map = mmap(NULL, map_size, PROT_READ | PROT_WRITE, MAP_SHARED, shm_fd,
                   0);
  require(map != MAP_FAILED, "child mmap MAP_SHARED");
  volatile uint32_t *words = (volatile uint32_t *)map;

  require(recv_byte(sock_fd) == 'A', "child recv ping");
  require(__atomic_load_n(&words[0], __ATOMIC_ACQUIRE) == 0x22334455U,
          "child sees initial sentinel");
  require(__atomic_load_n(&words[idx_308], __ATOMIC_ACQUIRE) == 0xCAFE0001U,
          "child sees parent write without msync");

  __atomic_store_n(&words[idx_308], 0xBEEF0002U, __ATOMIC_RELEASE);
  __atomic_store_n(&words[1], 0x55667788U, __ATOMIC_RELEASE);
  send_byte(sock_fd, 'B');

  require(munmap(map, map_size) == 0, "child munmap");
  require(close(shm_fd) == 0 && close(sock_fd) == 0, "child close fds");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 3 && strcmp(argv[1], "--child") == 0) {
    return run_child(atoi(argv[2]));
  }

  char tmpl[] = "/tmp/shm-cross-proc-XXXXXX";
  int shm_fd = mkstemp(tmpl);
  require(shm_fd >= 0, "mkstemp");
  require(unlink(tmpl) == 0, "unlink temp file");

  const size_t map_size = 4096;
  require(ftruncate(shm_fd, (off_t)map_size) == 0, "ftruncate 4096");

  void *map = mmap(NULL, map_size, PROT_READ | PROT_WRITE, MAP_SHARED, shm_fd,
                   0);
  require(map != MAP_FAILED, "parent mmap MAP_SHARED");

  volatile uint32_t *words = (volatile uint32_t *)map;
  const size_t idx_308 = 0x308U / sizeof(uint32_t);
  __atomic_store_n(&words[0], 0x22334455U, __ATOMIC_RELEASE);
  __atomic_store_n(&words[idx_308], 0x00000000U, __ATOMIC_RELEASE);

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

  __atomic_store_n(&words[idx_308], 0xCAFE0001U, __ATOMIC_RELEASE);
  send_byte(sv[0], 'A');

  require(recv_byte(sv[0]) == 'B', "parent recv pong");
  require(__atomic_load_n(&words[idx_308], __ATOMIC_ACQUIRE) == 0xBEEF0002U,
          "parent sees child write at 0x308 without msync");
  require(__atomic_load_n(&words[1], __ATOMIC_ACQUIRE) == 0x55667788U,
          "parent sees child write at word 1 without msync");

  int status = 0;
  require(waitpid(pid, &status, 0) == pid, "waitpid child");
  require(WIFEXITED(status) && WEXITSTATUS(status) == 0, "child exited 0");

  require(munmap(map, map_size) == 0, "parent munmap");
  require(close(sv[0]) == 0 && close(shm_fd) == 0, "parent close fds");

  printf("SHM_CROSS_PROC_IPC_ALL_OK\n");
  return 0;
}
