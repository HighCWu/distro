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
  fprintf(stderr, "mt-vfork-exec-runtime: %s (errno=%d: %s)\n", what, errno,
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

static int run_vfork_child(void) {
  char ping[16];
  memset(ping, 0, sizeof(ping));
  const char want[] = "VFORK_PING";
  read_exact(6, ping, sizeof(want) - 1, "child read fd 6");
  require(memcmp(ping, want, sizeof(want) - 1) == 0, "child ping matches");
  const char reply[] = "VFORK_EXEC_OK";
  write_all(7, reply, sizeof(reply) - 1, "child write fd 7");
  require(close(6) == 0 && close(7) == 0, "child close dup2 fds");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--vfork-child") == 0) {
    return run_vfork_child();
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
  char flag[] = "--vfork-child";
  char *child_argv[] = {self_exe, flag, NULL};
  const char *fallback = (argc > 0) ? argv[0] : NULL;

#ifdef __wasm__
  pid_t pid = (pid_t)syscall(SYS_clone, (long)(CLONE_VM | CLONE_VFORK | SIGCHLD),
                             0L, 0L, 0L, 0L);
#else
  pid_t pid = vfork();
#endif
  require(pid >= 0, "vfork / CLONE_VFORK");

  if (pid == 0) {
    if (dup2(in_pipe[0], 6) != 6 || dup2(out_pipe[1], 7) != 7) {
      _exit(11);
    }
    if (close(in_pipe[0]) != 0 || close(in_pipe[1]) != 0 ||
        close(out_pipe[0]) != 0 || close(out_pipe[1]) != 0) {
      _exit(12);
    }
    execve("/proc/self/exe", child_argv, environ);
    if (fallback != NULL) {
      execve(fallback, child_argv, environ);
    }
    _exit(13);
  }

  require(close(in_pipe[0]) == 0 && close(out_pipe[1]) == 0,
          "parent close unused pipe ends");

  const char ping[] = "VFORK_PING";
  write_all(in_pipe[1], ping, sizeof(ping) - 1, "parent write VFORK_PING");
  require(close(in_pipe[1]) == 0, "parent close in_pipe[1]");

  char reply[32];
  memset(reply, 0, sizeof(reply));
  const char expect[] = "VFORK_EXEC_OK";
  read_exact(out_pipe[0], reply, sizeof(expect) - 1, "parent read reply");
  require(memcmp(reply, expect, sizeof(expect) - 1) == 0,
          "child reply matches");
  require(close(out_pipe[0]) == 0, "parent close out_pipe[0]");

  int status = 0;
  for (;;) {
    pid_t wr = waitpid(pid, &status, 0);
    if (wr < 0 && errno == EINTR) {
      continue;
    }
    require(wr == pid, "waitpid child");
    break;
  }
  require(WIFEXITED(status) && WEXITSTATUS(status) == 0, "child exited 0");

  atomic_store_explicit(&sib.stop, 1, memory_order_release);
  require(pthread_join(s1, NULL) == 0, "pthread_join sib1");
  require(pthread_join(s2, NULL) == 0, "pthread_join sib2");

  printf("MT_VFORK_EXEC_ALL_OK\n");
  return 0;
}
