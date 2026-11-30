#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "sparse-zero-seek-runtime: %s (errno=%d: %s)\n", what, errno,
          strerror(errno));
  exit(1);
}

static void write_exact(int fd, const void *buf, size_t len, const char *what) {
  const char *p = (const char *)buf;
  size_t done = 0;
  while (done < len) {
    ssize_t n = write(fd, p + done, len - done);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    require(n > 0, what);
    done += (size_t)n;
  }
}

static void read_exact(int fd, void *buf, size_t len, const char *what) {
  char *p = (char *)buf;
  size_t done = 0;
  while (done < len) {
    ssize_t n = read(fd, p + done, len - done);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    require(n > 0, what);
    done += (size_t)n;
  }
}

static void check_zero_hole(int fd, off_t off, const char *what) {
  uint8_t buf[4096];
  memset(buf, 0xCC, sizeof(buf));
  require(lseek(fd, off, SEEK_SET) == off, "lseek zero hole");
  read_exact(fd, buf, sizeof(buf), what);
  for (size_t i = 0; i < sizeof(buf); i++) {
    require(buf[i] == 0U, what);
  }
}

int main(void) {
  char tmpl[] = "/tmp/sparse-zero-seek-XXXXXX";
  int fd = mkstemp(tmpl);
  require(fd >= 0, "mkstemp");
  require(unlink(tmpl) == 0, "unlink temp file");

  const off_t mid_off = (off_t)256 * 1024 * 1024;
  const off_t tail_base = (off_t)512 * 1024 * 1024;
  const off_t total_sz = tail_base + 8192;
  require(ftruncate(fd, total_sz) == 0, "ftruncate 512 MiB + 8 KiB");

  struct stat st;
  require(fstat(fd, &st) == 0 && st.st_size == total_sz, "fstat total_sz");

  check_zero_hole(fd, 0, "hole at 0");
  check_zero_hole(fd, mid_off, "hole at 256 MiB");
  check_zero_hole(fd, tail_base, "hole at 512 MiB");

  uint8_t tail_pat[4096];
  for (size_t i = 0; i < sizeof(tail_pat); i++) {
    tail_pat[i] = (uint8_t)((i * 13U + 5U) & 0xFFU);
  }
  require(lseek(fd, tail_base + 4096, SEEK_SET) == tail_base + 4096,
          "lseek tail write");
  write_exact(fd, tail_pat, sizeof(tail_pat), "write non-zero tail");

  uint8_t got[4096];
  memset(got, 0, sizeof(got));
  require(lseek(fd, -4096, SEEK_END) == tail_base + 4096,
          "lseek SEEK_END -4096");
  read_exact(fd, got, sizeof(got), "read tail via SEEK_END");
  require(memcmp(got, tail_pat, sizeof(tail_pat)) == 0, "tail pattern match");

  require(lseek(fd, -8192, SEEK_CUR) == tail_base, "lseek SEEK_CUR -8192");
  read_exact(fd, got, sizeof(got), "read hole before tail");
  for (size_t i = 0; i < sizeof(got); i++) {
    require(got[i] == 0U, "hole before tail still zero");
  }

  uint8_t mid_pat[4096];
  for (size_t i = 0; i < sizeof(mid_pat); i++) {
    mid_pat[i] = (uint8_t)((i * 19U + 1U) & 0xFFU);
  }
  require(pwrite(fd, mid_pat, sizeof(mid_pat), mid_off) ==
              (ssize_t)sizeof(mid_pat),
          "pwrite 256 MiB");

  memset(got, 0, sizeof(got));
  require(pread(fd, got, sizeof(got), mid_off) == (ssize_t)sizeof(got) &&
              memcmp(got, mid_pat, sizeof(mid_pat)) == 0,
          "pread 256 MiB match");
  check_zero_hole(fd, mid_off - 4096, "hole before 256 MiB");
  check_zero_hole(fd, mid_off + 4096, "hole after 256 MiB");

  memset(got, 0, sizeof(got));
  require(pread(fd, got, sizeof(got), tail_base + 4096) ==
              (ssize_t)sizeof(got) &&
              memcmp(got, tail_pat, sizeof(tail_pat)) == 0,
          "tail intact after mid pwrite");

  require(close(fd) == 0, "close fd");
  printf("SPARSE_ZERO_SEEK_ALL_OK\n");
  return 0;
}
