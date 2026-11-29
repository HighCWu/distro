#define _GNU_SOURCE
#include <errno.h>
#include <linux/futex.h>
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
  fprintf(stderr, "robust-list-fork-runtime: %s (errno=%d: %s)\n", what, errno,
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

static int register_and_verify_robust(struct robust_list_head *head) {
  memset(head, 0, sizeof(*head));
  head->list.next = &head->list;
  if (syscall(SYS_set_robust_list, head, sizeof(*head)) != 0) {
    return -1;
  }
  struct robust_list_head *got_head = NULL;
  size_t got_len = 0;
  if (syscall(SYS_get_robust_list, 0, &got_head, &got_len) != 0) {
    return -1;
  }
  if (got_head != head || got_len != sizeof(*head)) {
    return -1;
  }
  return 0;
}

struct sibling_ctx {
  atomic_int ready;
  atomic_int stop;
};

static void *sibling_thread(void *arg) {
  struct sibling_ctx *ctx = (struct sibling_ctx *)arg;
  struct robust_list_head sib_head;
  require(register_and_verify_robust(&sib_head) == 0,
          "sibling set/get_robust_list");
  atomic_store_explicit(&ctx->ready, 1, memory_order_release);
  struct timespec ts = {.tv_sec = 0, .tv_nsec = 2000000L};
  while (atomic_load_explicit(&ctx->stop, memory_order_acquire) == 0) {
    nanosleep(&ts, NULL);
  }
  return NULL;
}

static int run_exec_child(int wfd) {
  struct robust_list_head exec_head;
  require(register_and_verify_robust(&exec_head) == 0,
          "exec child set/get_robust_list");
  const char msg[] = "ROBUST_EXEC_OK";
  write_all(wfd, msg, sizeof(msg) - 1, "exec child write");
  require(close(wfd) == 0, "exec child close wfd");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 3 && strcmp(argv[1], "--robust-exec") == 0) {
    return run_exec_child(atoi(argv[2]));
  }

  struct robust_list_head main_head;
  require(register_and_verify_robust(&main_head) == 0,
          "main set/get_robust_list");

  struct sibling_ctx sib;
  atomic_init(&sib.ready, 0);
  atomic_init(&sib.stop, 0);
  pthread_t th;
  require(pthread_create(&th, NULL, sibling_thread, &sib) == 0,
          "pthread_create sibling");
  while (atomic_load_explicit(&sib.ready, memory_order_acquire) == 0) {
    sched_yield();
  }

  int pfd[2] = {-1, -1};
  require(pipe(pfd) == 0, "pipe");

  pid_t child = do_fork();
  require(child >= 0, "multithreaded fork");
  if (child == 0) {
    if (close(pfd[0]) != 0) {
      _exit(11);
    }
    struct robust_list_head fork_head;
    if (register_and_verify_robust(&fork_head) != 0) {
      _exit(12);
    }
    char wfd_str[16];
    snprintf(wfd_str, sizeof(wfd_str), "%d", pfd[1]);
    char self_exe[] = "/proc/self/exe";
    char flag[] = "--robust-exec";
    char *child_argv[] = {self_exe, flag, wfd_str, NULL};
    execve("/proc/self/exe", child_argv, environ);
    if (argc > 0 && argv[0] != NULL) {
      execve(argv[0], child_argv, environ);
    }
    _exit(13);
  }

  require(close(pfd[1]) == 0, "parent close pfd[1]");

  const char expect[] = "ROBUST_EXEC_OK";
  char reply[32];
  memset(reply, 0, sizeof(reply));
  read_exact(pfd[0], reply, sizeof(expect) - 1, "parent read ROBUST_EXEC_OK");
  require(memcmp(reply, expect, sizeof(expect) - 1) == 0,
          "exec child reply matches");
  require(close(pfd[0]) == 0, "parent close pfd[0]");

  int status = 0;
  for (;;) {
    pid_t wr = waitpid(child, &status, 0);
    if (wr < 0 && errno == EINTR) {
      continue;
    }
    require(wr == child, "waitpid child");
    break;
  }
  require(WIFEXITED(status) && WEXITSTATUS(status) == 0, "child exited 0");

  struct robust_list_head *got_head = NULL;
  size_t got_len = 0;
  require(syscall(SYS_get_robust_list, 0, &got_head, &got_len) == 0 &&
              got_head == &main_head && got_len == sizeof(main_head),
          "main robust list intact after fork");

  atomic_store_explicit(&sib.stop, 1, memory_order_release);
  require(pthread_join(th, NULL) == 0, "pthread_join sibling");

  printf("ROBUST_LIST_FORK_ALL_OK\n");
  return 0;
}
