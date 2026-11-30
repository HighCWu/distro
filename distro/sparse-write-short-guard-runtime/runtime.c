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
  fprintf(stderr, "sparse-write-short-guard-runtime: %s (errno=%d: %s)\n",
          what, errno, strerror(errno));
  exit(1);
}

static void pwrite_exact(int fd, const void *buf, size_t len, off_t off,
                         const char *what) {
  const char *p = (const char *)buf;
  size_t done = 0;
  while (done < len) {
    ssize_t n = pwrite(fd, p + done, len - done, off + (off_t)done);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    require(n > 0, what);
    done += (size_t)n;
  }
}

static void pread_exact(int fd, void *buf, size_t len, off_t off,
                        const char *what) {
  char *p = (char *)buf;
  size_t done = 0;
  while (done < len) {
    ssize_t n = pread(fd, p + done, len - done, off + (off_t)done);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    require(n > 0, what);
    done += (size_t)n;
  }
}

int main(void) {
  char tmpl[] = "/tmp/sparse-short-guard-XXXXXX";
  int fd = mkstemp(tmpl);
  require(fd >= 0, "mkstemp");
  require(unlink(tmpl) == 0, "unlink temp file");

  const off_t base_off = (off_t)256 * 1024 * 1024;
  const off_t end_size = base_off + 65536;
  require(ftruncate(fd, end_size) == 0, "ftruncate >= 256 MiB");

  struct stat st;
  require(fstat(fd, &st) == 0 && st.st_size == end_size, "fstat 256 MiB+");

  uint8_t hole[4096];
  memset(hole, 0xA5, sizeof(hole));
  pread_exact(fd, hole, sizeof(hole), base_off - 4096, "pread sparse hole");
  for (size_t i = 0; i < sizeof(hole); i++) {
    require(hole[i] == 0U, "sparse hole byte == 0");
  }

  uint8_t pat[8192];
  for (size_t i = 0; i < sizeof(pat); i++) {
    pat[i] = (uint8_t)((i * 7U + 0x3DU) & 0xFFU);
  }
  pwrite_exact(fd, pat, sizeof(pat), base_off, "pwrite 8 KiB at 256 MiB");
  require(fsync(fd) == 0, "fsync after pwrite");

  uint8_t got[8192];
  memset(got, 0, sizeof(got));
  pread_exact(fd, got, sizeof(got), base_off, "pread 8 KiB at 256 MiB");
  require(memcmp(got, pat, sizeof(pat)) == 0, "high-offset pwrite/pread match");

  require(ftruncate(fd, base_off + 4096) == 0, "ftruncate shrink to +4 KiB");
  require(ftruncate(fd, end_size) == 0, "ftruncate re-extend");
  require(fsync(fd) == 0, "fsync after re-extend");

  memset(got, 0x5A, sizeof(got));
  pread_exact(fd, got, sizeof(got), base_off, "pread after shrink/extend");
  require(memcmp(got, pat, 4096) == 0, "first 4 KiB preserved");
  for (size_t i = 4096; i < sizeof(got); i++) {
    require(got[i] == 0U, "truncated/re-extended tail zeroed");
  }

  require(close(fd) == 0, "close fd");
  printf("SPARSE_WRITE_SHORT_GUARD_ALL_OK\n");
  return 0;
}
