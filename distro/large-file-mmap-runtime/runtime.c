#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static const off_t HI_OFF = (off_t)1280 * 1024 * 1024;
static const size_t PAGE_SZ = 4096;

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "large-file-mmap-runtime: %s (errno=%d: %s)\n", what, errno,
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

static int run_exec_child(int fd, int wfd) {
  struct stat st;
  require(fstat(fd, &st) == 0 && st.st_size == HI_OFF + (off_t)PAGE_SZ,
          "exec child fstat large size");

  uint32_t got = 0;
  require(pread(fd, &got, sizeof(got), HI_OFF + 8) == (ssize_t)sizeof(got),
          "exec child pread hi_off + 8");
  require(got == 0xDEAD99AAU, "exec child sees fork child write");

  uint32_t v4 = 0x44556677U;
  require(pwrite(fd, &v4, sizeof(v4), HI_OFF + 12) == (ssize_t)sizeof(v4),
          "exec child pwrite hi_off + 12");

  const char ok[] = "LARGE_EXEC_OK";
  write_all(wfd, ok, sizeof(ok) - 1, "exec child write pipe");
  require(close(wfd) == 0 && close(fd) == 0, "exec child close fds");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 4 && strcmp(argv[1], "--large-exec") == 0) {
    return run_exec_child(atoi(argv[2]), atoi(argv[3]));
  }

  char tmpl[] = "/tmp/large-file-mmap-XXXXXX";
  int fd = mkstemp(tmpl);
  require(fd >= 0, "mkstemp");
  require(unlink(tmpl) == 0, "unlink temp file");

  require(ftruncate(fd, HI_OFF + (off_t)PAGE_SZ) == 0,
          "ftruncate > 1 GiB sparse");
  struct stat st;
  require(fstat(fd, &st) == 0 && st.st_size == HI_OFF + (off_t)PAGE_SZ,
          "fstat > 1 GiB size");

  uint32_t v1 = 0xCAFE5566U;
  require(pwrite(fd, &v1, sizeof(v1), HI_OFF) == (ssize_t)sizeof(v1),
          "pwrite hi_off");
  uint32_t got1 = 0;
  require(pread(fd, &got1, sizeof(got1), HI_OFF) == (ssize_t)sizeof(got1) &&
              got1 == v1,
          "pread hi_off matches");

  void *m1 =
      mmap(NULL, PAGE_SZ, PROT_READ | PROT_WRITE, MAP_SHARED, fd, HI_OFF);
  require(m1 != MAP_FAILED, "parent initial mmap hi_off");
  volatile uint32_t *w1 = (volatile uint32_t *)m1;
  require(w1[0] == v1, "mmap sees pwrite");
  w1[1] = 0xBEEF7788U;
  require(munmap(m1, PAGE_SZ) == 0, "parent munmap m1");

  uint32_t got2 = 0;
  require(pread(fd, &got2, sizeof(got2), HI_OFF + 4) == (ssize_t)sizeof(got2) &&
              got2 == 0xBEEF7788U,
          "pread sees mmap write");

  int pfd[2] = {-1, -1};
  require(pipe(pfd) == 0, "pipe");

  pid_t child = do_fork();
  require(child >= 0, "fork");
  if (child == 0) {
    if (close(pfd[0]) != 0) {
      _exit(10);
    }
    struct stat cst;
    if (fstat(fd, &cst) != 0 || cst.st_size != HI_OFF + (off_t)PAGE_SZ) {
      _exit(11);
    }
    void *cm =
        mmap(NULL, PAGE_SZ, PROT_READ | PROT_WRITE, MAP_SHARED, fd, HI_OFF);
    if (cm == MAP_FAILED) {
      _exit(12);
    }
    volatile uint32_t *cw = (volatile uint32_t *)cm;
    if (cw[0] != 0xCAFE5566U || cw[1] != 0xBEEF7788U) {
      _exit(13);
    }
    cw[2] = 0xDEAD99AAU;
    if (munmap(cm, PAGE_SZ) != 0) {
      _exit(14);
    }
    char fd_str[16];
    char wfd_str[16];
    snprintf(fd_str, sizeof(fd_str), "%d", fd);
    snprintf(wfd_str, sizeof(wfd_str), "%d", pfd[1]);
    char self_exe[] = "/proc/self/exe";
    char flag[] = "--large-exec";
    char *c_argv[] = {self_exe, flag, fd_str, wfd_str, NULL};
    execve("/proc/self/exe", c_argv, environ);
    if (argc > 0 && argv[0] != NULL) {
      execve(argv[0], c_argv, environ);
    }
    _exit(15);
  }

  require(close(pfd[1]) == 0, "parent close pfd[1]");

  const char expect[] = "LARGE_EXEC_OK";
  char reply[32];
  memset(reply, 0, sizeof(reply));
  read_exact(pfd[0], reply, sizeof(expect) - 1, "parent read LARGE_EXEC_OK");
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

  void *m2 = mmap(NULL, PAGE_SZ, PROT_READ, MAP_SHARED, fd, HI_OFF);
  require(m2 != MAP_FAILED, "parent re-mmap hi_off");
  const volatile uint32_t *w2 = (const volatile uint32_t *)m2;
  require(w2[2] == 0xDEAD99AAU && w2[3] == 0x44556677U,
          "parent mmap sees fork and exec child writes");
  require(munmap((void *)m2, PAGE_SZ) == 0, "parent munmap m2");

  uint32_t got4 = 0;
  require(pread(fd, &got4, sizeof(got4), HI_OFF + 12) == (ssize_t)sizeof(got4) &&
              got4 == 0x44556677U,
          "pread sees exec child pwrite");

  require(close(fd) == 0, "close fd");
  printf("LARGE_FILE_MMAP_ALL_OK\n");
  return 0;
}
