#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "mt-private-file-fork-runtime: %s (errno=%d: %s)\n", what,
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

static int run_exec_child(int wfd) {
  const char msg[] = "EXEC_OK";
  write_all(wfd, msg, sizeof(msg) - 1, "exec child write");
  require(close(wfd) == 0, "exec child close wfd");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 3 && strcmp(argv[1], "--exec-ok") == 0) {
    return run_exec_child(atoi(argv[2]));
  }

  char tmpl[] = "/tmp/mt-priv-file-XXXXXX";
  int fd = mkstemp(tmpl);
  require(fd >= 0, "mkstemp");
  require(unlink(tmpl) == 0, "unlink temp file");

  const size_t page_sz = 4096;
  uint32_t page_buf[1024];
  for (size_t i = 0; i < 1024; i++) {
    page_buf[i] = 0x44556677U;
  }
  write_all(fd, page_buf, page_sz, "write page 0");
  for (size_t i = 0; i < 1024; i++) {
    page_buf[i] = 0x8899AABBU;
  }
  write_all(fd, page_buf, page_sz, "write page 1");

  void *map = mmap(NULL, page_sz, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd,
                   (off_t)page_sz);
  require(map != MAP_FAILED, "mmap MAP_PRIVATE page 1");
  volatile uint32_t *words = (volatile uint32_t *)map;
  require(words[0] == 0x8899AABBU, "initial MAP_PRIVATE value");

  words[0] = 0xCAFE1122U;
  words[1] = 0xDEAD3344U;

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

  int pfd[2] = {-1, -1};
  require(pipe(pfd) == 0, "pipe");

  pid_t child = do_fork();
  require(child >= 0, "multithreaded fork");
  if (child == 0) {
    if (close(pfd[0]) != 0) {
      _exit(11);
    }
    if (words[0] != 0xCAFE1122U || words[1] != 0xDEAD3344U) {
      _exit(12);
    }
    words[0] = 0xBEEF5566U;
    words[1] = 0xF00D7788U;
    if (words[0] != 0xBEEF5566U || words[1] != 0xF00D7788U) {
      _exit(13);
    }
    uint32_t disk_word = 0;
    if (pread(fd, &disk_word, sizeof(disk_word), (off_t)page_sz) !=
            (ssize_t)sizeof(disk_word) ||
        disk_word != 0x8899AABBU) {
      _exit(14);
    }
    char wfd_str[16];
    snprintf(wfd_str, sizeof(wfd_str), "%d", pfd[1]);
    char self_exe[] = "/proc/self/exe";
    char flag[] = "--exec-ok";
    char *child_argv[] = {self_exe, flag, wfd_str, NULL};
    execve("/proc/self/exe", child_argv, environ);
    if (argc > 0 && argv[0] != NULL) {
      execve(argv[0], child_argv, environ);
    }
    _exit(15);
  }

  require(close(pfd[1]) == 0, "parent close pfd[1]");

  char reply[16];
  memset(reply, 0, sizeof(reply));
  read_exact(pfd[0], reply, 7, "parent read EXEC_OK");
  require(memcmp(reply, "EXEC_OK", 7) == 0, "exec child reply matches");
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

  require(words[0] == 0xCAFE1122U && words[1] == 0xDEAD3344U,
          "parent MAP_PRIVATE isolated from child COW writes");
  words[2] = 0x12345678U;
  uint32_t disk_word = 0;
  require(pread(fd, &disk_word, sizeof(disk_word), (off_t)page_sz) ==
              (ssize_t)sizeof(disk_word) &&
          disk_word == 0x8899AABBU,
          "backing file untouched by MAP_PRIVATE");

  atomic_store_explicit(&sib.stop, 1, memory_order_release);
  require(pthread_join(s1, NULL) == 0, "pthread_join sib1");
  require(pthread_join(s2, NULL) == 0, "pthread_join sib2");

  require(munmap(map, page_sz) == 0, "munmap");
  require(close(fd) == 0, "close fd");

  printf("MT_PRIVATE_FILE_FORK_ALL_OK\n");
  return 0;
}
