#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "nested-vfork-exec-runtime: %s (errno=%d: %s)\n", what, errno,
          strerror(errno));
  exit(1);
}

static void write_all(int fd, const char *buf, size_t len, const char *what) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, buf + off, len - off);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    require(n > 0, what);
    off += (size_t)n;
  }
}

static void read_exact(int fd, char *buf, size_t len, const char *what) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = read(fd, buf + off, len - off);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    require(n > 0, what);
    off += (size_t)n;
  }
}

struct sibling_ctx {
  atomic_int started;
  atomic_int stop;
};

static void *sibling_thread(void *arg) {
  struct sibling_ctx *ctx = (struct sibling_ctx *)arg;
  atomic_fetch_add_explicit(&ctx->started, 1, memory_order_release);
  struct timespec ts = {.tv_sec = 0, .tv_nsec = 2000000L};
  while (atomic_load_explicit(&ctx->stop, memory_order_acquire) == 0) {
    nanosleep(&ts, NULL);
  }
  return NULL;
}

static int run_grandchild(void) {
  char ping[16];
  memset(ping, 0, sizeof(ping));
  const char want[] = "NESTED_PING";
  read_exact(6, ping, sizeof(want) - 1, "grandchild read fd 6");
  require(memcmp(ping, want, sizeof(want) - 1) == 0, "grandchild ping matches");
  const char reply[] = "NESTED_VFORK_EXEC_OK";
  write_all(7, reply, sizeof(reply) - 1, "grandchild write fd 7");
  require(close(6) == 0 && close(7) == 0, "grandchild close dup2 fds");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--nested-gc") == 0) {
    return run_grandchild();
  }

  struct sibling_ctx sib;
  atomic_init(&sib.started, 0);
  atomic_init(&sib.stop, 0);
  pthread_t s1;
  pthread_t s2;
  require(pthread_create(&s1, NULL, sibling_thread, &sib) == 0,
          "pthread_create sib1");
  require(pthread_create(&s2, NULL, sibling_thread, &sib) == 0,
          "pthread_create sib2");
  while (atomic_load_explicit(&sib.started, memory_order_acquire) < 2) {
    sched_yield();
  }

  int in_pipe[2] = {-1, -1};
  int out_pipe[2] = {-1, -1};
  require(pipe(in_pipe) == 0 && pipe(out_pipe) == 0, "pipe");

  char self_exe[] = "/proc/self/exe";
  char flag[] = "--nested-gc";
  char *gc_argv[] = {self_exe, flag, NULL};
  const char *fallback = (argc > 0) ? argv[0] : NULL;

  const char ping[] = "NESTED_PING";
  write_all(in_pipe[1], ping, sizeof(ping) - 1, "parent write NESTED_PING");

#ifdef __wasm__
  pid_t pid1 = (pid_t)syscall(
      SYS_clone, (long)(CLONE_VM | CLONE_VFORK | SIGCHLD), 0L, 0L, 0L, 0L);
#else
  pid_t pid1 = vfork();
#endif
  require(pid1 >= 0, "outer vfork / CLONE_VFORK");

  if (pid1 == 0) {
#ifdef __wasm__
    pid_t pid2 = (pid_t)syscall(
        SYS_clone, (long)(CLONE_VM | CLONE_VFORK | SIGCHLD), 0L, 0L, 0L, 0L);
#else
    pid_t pid2 = vfork();
#endif
    if (pid2 < 0) {
      _exit(10);
    }
    if (pid2 == 0) {
      if (dup2(in_pipe[0], 6) != 6 || dup2(out_pipe[1], 7) != 7) {
        _exit(11);
      }
      if (close(in_pipe[0]) != 0 || close(in_pipe[1]) != 0 ||
          close(out_pipe[0]) != 0 || close(out_pipe[1]) != 0) {
        _exit(12);
      }
      execve("/proc/self/exe", gc_argv, environ);
      if (fallback != NULL) {
        execve(fallback, gc_argv, environ);
      }
      _exit(13);
    }
    if (close(in_pipe[0]) != 0 || close(in_pipe[1]) != 0 ||
        close(out_pipe[0]) != 0 || close(out_pipe[1]) != 0) {
      _exit(14);
    }
    int gc_status = 0;
    for (;;) {
      pid_t wr = waitpid(pid2, &gc_status, 0);
      if (wr < 0 && errno == EINTR) {
        continue;
      }
      if (wr != pid2) {
        _exit(15);
      }
      break;
    }
    _exit((WIFEXITED(gc_status) && WEXITSTATUS(gc_status) == 0) ? 0 : 16);
  }

  require(close(in_pipe[0]) == 0 && close(in_pipe[1]) == 0 &&
              close(out_pipe[1]) == 0,
          "parent close unused pipe ends");

  char reply[32];
  memset(reply, 0, sizeof(reply));
  const char expect[] = "NESTED_VFORK_EXEC_OK";
  read_exact(out_pipe[0], reply, sizeof(expect) - 1, "parent read reply");
  require(memcmp(reply, expect, sizeof(expect) - 1) == 0,
          "grandchild reply matches");
  require(close(out_pipe[0]) == 0, "parent close out_pipe[0]");

  int st1 = 0;
  for (;;) {
    pid_t wr = waitpid(pid1, &st1, 0);
    if (wr < 0 && errno == EINTR) {
      continue;
    }
    require(wr == pid1, "waitpid middle child");
    break;
  }
  require(WIFEXITED(st1) && WEXITSTATUS(st1) == 0, "middle child exited 0");

  atomic_store_explicit(&sib.stop, 1, memory_order_release);
  require(pthread_join(s1, NULL) == 0, "pthread_join sib1");
  require(pthread_join(s2, NULL) == 0, "pthread_join sib2");

  printf("NESTED_VFORK_EXEC_ALL_OK\n");
  return 0;
}
