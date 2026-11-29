#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "double-fork-exec-runtime: %s (errno=%d: %s)\n", what, errno,
          strerror(errno));
  exit(1);
}

static pid_t do_fork(void) {
#ifdef __wasm__
  return (pid_t)syscall(SYS_clone, (long)SIGCHLD, 0L, 0L, 0L, 0L);
#else
  return fork();
#endif
}

static void write_all(int fd, const void *buf, size_t len, const char *what) {
  const char *p = (const char *)buf;
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, p + off, len - off);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    require(n > 0, what);
    off += (size_t)n;
  }
}

static void read_exact(int fd, void *buf, size_t len, const char *what) {
  char *p = (char *)buf;
  size_t off = 0;
  while (off < len) {
    ssize_t n = read(fd, p + off, len - off);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    require(n > 0, what);
    off += (size_t)n;
  }
}

static int run_grandchild(int wfd, pid_t orig_parent) {
  require(getpid() != orig_parent, "grandchild pid differs from parent");
  const char msg[] = "DAEMON_GC_OK";
  write_all(wfd, msg, sizeof(msg) - 1, "grandchild write pipe");
  require(close(wfd) == 0, "grandchild close wfd");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 4 && strcmp(argv[1], "--daemon-gc") == 0) {
    return run_grandchild(atoi(argv[2]), (pid_t)atol(argv[3]));
  }

  int pfd[2] = {-1, -1};
  require(pipe(pfd) == 0, "pipe");

  pid_t orig_parent = getpid();
  pid_t child = do_fork();
  require(child >= 0, "first fork");
  if (child == 0) {
    if (setsid() < 0) {
      _exit(10);
    }
    pid_t gc = do_fork();
    if (gc < 0) {
      _exit(11);
    }
    if (gc > 0) {
      if (close(pfd[0]) != 0 || close(pfd[1]) != 0) {
        _exit(12);
      }
      _exit(0);
    }
    if (close(pfd[0]) != 0) {
      _exit(13);
    }
    char wfd_str[16];
    char ppid_str[24];
    snprintf(wfd_str, sizeof(wfd_str), "%d", pfd[1]);
    snprintf(ppid_str, sizeof(ppid_str), "%ld", (long)orig_parent);
    char self_exe[] = "/proc/self/exe";
    char flag[] = "--daemon-gc";
    char *gc_argv[] = {self_exe, flag, wfd_str, ppid_str, NULL};
    execve("/proc/self/exe", gc_argv, environ);
    if (argc > 0 && argv[0] != NULL) {
      execve(argv[0], gc_argv, environ);
    }
    _exit(14);
  }

  require(close(pfd[1]) == 0, "parent close pfd[1]");

  int status = 0;
  for (;;) {
    pid_t wr = waitpid(child, &status, 0);
    if (wr < 0 && errno == EINTR) {
      continue;
    }
    require(wr == child, "waitpid middle child");
    break;
  }
  require(WIFEXITED(status) && WEXITSTATUS(status) == 0,
          "middle child exited 0");

  const char expect[] = "DAEMON_GC_OK";
  char reply[32];
  memset(reply, 0, sizeof(reply));
  read_exact(pfd[0], reply, sizeof(expect) - 1, "parent read DAEMON_GC_OK");
  require(memcmp(reply, expect, sizeof(expect) - 1) == 0,
          "grandchild reply matches");
  require(close(pfd[0]) == 0, "parent close pfd[0]");

  printf("DOUBLE_FORK_EXEC_ALL_OK\n");
  return 0;
}
