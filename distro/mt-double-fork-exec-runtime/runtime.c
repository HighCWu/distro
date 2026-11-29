#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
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
  fprintf(stderr, "mt-double-fork-exec-runtime: %s (errno=%d: %s)\n", what,
          errno, strerror(errno));
  exit(1);
}

static pid_t do_fork(void) {
#ifdef __wasm__
  return (pid_t)syscall(SYS_clone, (long)SIGCHLD, 0L, 0L, 0L, 0L);
#else
  return fork();
#endif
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

static int run_grandchild(int rfd, int wfd) {
  char ping[5];
  memset(ping, 0, sizeof(ping));
  read_exact(rfd, ping, 4, "grandchild read PING");
  require(memcmp(ping, "PING", 4) == 0, "grandchild PING matches");
  const char reply[] = "GRANDCHILD_EXEC_OK";
  write_all(wfd, reply, sizeof(reply) - 1, "grandchild write reply");
  require(close(rfd) == 0 && close(wfd) == 0, "grandchild close fds");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 4 && strcmp(argv[1], "--grandchild") == 0) {
    return run_grandchild(atoi(argv[2]), atoi(argv[3]));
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

  int p_to_gc[2] = {-1, -1};
  int gc_to_p[2] = {-1, -1};
  require(pipe(p_to_gc) == 0 && pipe(gc_to_p) == 0, "pipe");

  pid_t child = do_fork();
  require(child >= 0, "first fork");
  if (child == 0) {
    pid_t gc = do_fork();
    if (gc < 0) {
      _exit(11);
    }
    if (gc > 0) {
      _exit(0);
    }
    if (close(p_to_gc[1]) != 0 || close(gc_to_p[0]) != 0) {
      _exit(12);
    }
    char rfd_str[16];
    char wfd_str[16];
    snprintf(rfd_str, sizeof(rfd_str), "%d", p_to_gc[0]);
    snprintf(wfd_str, sizeof(wfd_str), "%d", gc_to_p[1]);
    char self_exe[] = "/proc/self/exe";
    char flag[] = "--grandchild";
    char *gc_argv[] = {self_exe, flag, rfd_str, wfd_str, NULL};
    execve("/proc/self/exe", gc_argv, environ);
    if (argc > 0 && argv[0] != NULL) {
      execve(argv[0], gc_argv, environ);
    }
    _exit(13);
  }

  require(close(p_to_gc[0]) == 0 && close(gc_to_p[1]) == 0,
          "parent close unused pipe ends");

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

  write_all(p_to_gc[1], "PING", 4, "parent write PING");
  require(close(p_to_gc[1]) == 0, "parent close p_to_gc[1]");

  char reply[32];
  memset(reply, 0, sizeof(reply));
  const char expect[] = "GRANDCHILD_EXEC_OK";
  read_exact(gc_to_p[0], reply, sizeof(expect) - 1, "parent read reply");
  require(memcmp(reply, expect, sizeof(expect) - 1) == 0,
          "grandchild reply matches");
  require(close(gc_to_p[0]) == 0, "parent close gc_to_p[0]");

  atomic_store_explicit(&sib.stop, 1, memory_order_release);
  require(pthread_join(s1, NULL) == 0, "pthread_join sib1");
  require(pthread_join(s2, NULL) == 0, "pthread_join sib2");

  printf("MT_DOUBLE_FORK_EXEC_ALL_OK\n");
  return 0;
}
