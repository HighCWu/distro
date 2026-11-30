#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "memfd-seal-truncate-runtime: %s (errno=%d: %s)\n", what,
          errno, strerror(errno));
  exit(1);
}

int main(void) {
  int fd = memfd_create("fex-test", MFD_CLOEXEC | MFD_ALLOW_SEALING);
  require(fd >= 0, "memfd_create");
  require((fcntl(fd, F_GETFD) & FD_CLOEXEC) != 0, "memfd cloexec");
  require(fcntl(fd, F_GET_SEALS) == 0, "initial seals == 0");

  require(ftruncate(fd, 8192) == 0, "ftruncate 8192");
  struct stat st;
  require(fstat(fd, &st) == 0 && st.st_size == 8192, "fstat 8192");

  uint8_t pat[1024];
  for (size_t i = 0; i < sizeof(pat); i++) {
    pat[i] = (uint8_t)((i * 11U + 3U) & 0xFFU);
  }
  require(pwrite(fd, pat, sizeof(pat), 4096) == (ssize_t)sizeof(pat),
          "pwrite 4096");

  uint8_t got[1024];
  memset(got, 0, sizeof(got));
  require(pread(fd, got, sizeof(got), 4096) == (ssize_t)sizeof(got),
          "pread 4096");
  require(memcmp(got, pat, sizeof(pat)) == 0, "pread 4096 matches");

  memset(got, 0xAA, sizeof(got));
  require(pread(fd, got, sizeof(got), 0) == (ssize_t)sizeof(got), "pread 0");
  for (size_t i = 0; i < sizeof(got); i++) {
    require(got[i] == 0U, "sparse hole [0, 1024) == 0");
  }

  require(ftruncate(fd, 4096) == 0, "ftruncate shrink 4096");
  require(ftruncate(fd, 8192) == 0, "ftruncate re-extend 8192");
  memset(got, 0x55, sizeof(got));
  require(pread(fd, got, sizeof(got), 4096) == (ssize_t)sizeof(got),
          "pread after truncate");
  for (size_t i = 0; i < sizeof(got); i++) {
    require(got[i] == 0U, "truncated tail zeroed");
  }

  require(pwrite(fd, pat, sizeof(pat), 2048) == (ssize_t)sizeof(pat),
          "pwrite 2048");

  const int seals = F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE;
  require(fcntl(fd, F_ADD_SEALS, seals) == 0, "F_ADD_SEALS");
  require(fcntl(fd, F_GET_SEALS) == seals, "F_GET_SEALS matches");

  require(ftruncate(fd, 4096) == -1 && errno == EPERM,
          "F_SEAL_SHRINK EPERM");
  require(ftruncate(fd, 16384) == -1 && errno == EPERM,
          "F_SEAL_GROW EPERM");
  require(pwrite(fd, pat, 16, 0) == -1 && errno == EPERM,
          "F_SEAL_WRITE EPERM");

  memset(got, 0, sizeof(got));
  require(pread(fd, got, sizeof(got), 2048) == (ssize_t)sizeof(got) &&
              memcmp(got, pat, sizeof(pat)) == 0,
          "pread 2048 after sealing");

  require(close(fd) == 0, "close memfd");
  printf("MEMFD_SEAL_TRUNCATE_ALL_OK\n");
  return 0;
}
