#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <spawn.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "mt-posix-spawn-runtime: %s (errno=%d: %s)\n", what, errno,
          strerror(errno));
  exit(1);
}

static void spawn_and_verify(const char *exe_fallback, const char *tag) {
  int pfd[2] = {-1, -1};
  require(pipe(pfd) == 0, "pipe");
  require(fcntl(pfd[0], F_SETFD, FD_CLOEXEC) == 0, "pfd[0] cloexec");

  char fd_arg[16];
  snprintf(fd_arg, sizeof(fd_arg), "%d", pfd[1]);

  posix_spawn_file_actions_t fa;
  require(posix_spawn_file_actions_init(&fa) == 0, "file_actions_init");
  require(posix_spawn_file_actions_addclose(&fa, pfd[0]) == 0,
          "file_actions_addclose pfd[0]");

  char self_exe[] = "/proc/self/exe";
  char child_flag[] = "--child";
  char tag_buf[32];
  snprintf(tag_buf, sizeof(tag_buf), "%s", tag);
  char *child_argv[] = {self_exe, child_flag, fd_arg, tag_buf, NULL};

  pid_t pid = -1;
  int rc = posix_spawn(&pid, "/proc/self/exe", &fa, NULL, child_argv, environ);
  if (rc != 0 && exe_fallback != NULL) {
    rc = posix_spawn(&pid, exe_fallback, &fa, NULL, child_argv, environ);
  }
  require(rc == 0, "posix_spawn");
  require(posix_spawn_file_actions_destroy(&fa) == 0, "file_actions_destroy");
  require(close(pfd[1]) == 0, "close pfd[1]");

  char buf[32];
  size_t want = strlen(tag);
  size_t got = 0;
  while (got < want) {
    ssize_t n = read(pfd[0], buf + got, want - got);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    require(n > 0, "read child tag");
    got += (size_t)n;
  }
  buf[got] = '\0';
  require(strcmp(buf, tag) == 0, "child tag matches");
  require(close(pfd[0]) == 0, "close pfd[0]");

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

struct worker_ctx {
  const char *exe_fallback;
  const char *tag;
};

static void *spawn_worker(void *arg) {
  struct worker_ctx *ctx = (struct worker_ctx *)arg;
  spawn_and_verify(ctx->exe_fallback, ctx->tag);
  return NULL;
}

int main(int argc, char **argv) {
  if (argc == 4 && strcmp(argv[1], "--child") == 0) {
    int wfd = atoi(argv[2]);
    size_t len = strlen(argv[3]);
    size_t off = 0;
    while (off < len) {
      ssize_t n = write(wfd, argv[3] + off, len - off);
      if (n < 0 && errno == EINTR) {
        continue;
      }
      require(n > 0, "child write tag");
      off += (size_t)n;
    }
    require(close(wfd) == 0, "child close wfd");
    return 0;
  }

  const char *fallback = (argc > 0) ? argv[0] : NULL;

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

  spawn_and_verify(fallback, "MAIN_MT_1");
  spawn_and_verify(fallback, "MAIN_MT_2");

  struct worker_ctx w1 = {.exe_fallback = fallback, .tag = "WORKER_A"};
  struct worker_ctx w2 = {.exe_fallback = fallback, .tag = "WORKER_B"};
  pthread_t tw1;
  pthread_t tw2;
  require(pthread_create(&tw1, NULL, spawn_worker, &w1) == 0,
          "pthread_create worker1");
  require(pthread_create(&tw2, NULL, spawn_worker, &w2) == 0,
          "pthread_create worker2");
  require(pthread_join(tw1, NULL) == 0, "pthread_join worker1");
  require(pthread_join(tw2, NULL) == 0, "pthread_join worker2");

  atomic_store_explicit(&sib.stop, 1, memory_order_release);
  require(pthread_join(s1, NULL) == 0, "pthread_join sib1");
  require(pthread_join(s2, NULL) == 0, "pthread_join sib2");

  printf("MT_POSIX_SPAWN_ALL_OK\n");
  return 0;
}
