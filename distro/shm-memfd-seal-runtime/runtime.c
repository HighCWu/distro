#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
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
  fprintf(stderr, "shm-memfd-seal-runtime: %s (errno=%d: %s)\n", what, errno,
          strerror(errno));
  exit(1);
}

int main(void) {
  int fd = memfd_create("shm-memfd-seal", MFD_CLOEXEC | MFD_ALLOW_SEALING);
  require(fd >= 0, "memfd_create");
  require((fcntl(fd, F_GETFD) & FD_CLOEXEC) != 0, "memfd cloexec");
  require(fcntl(fd, F_GET_SEALS) == 0, "initial seals == 0");

  const size_t size = 4096;
  require(ftruncate(fd, (off_t)size) == 0, "ftruncate 4096");

  struct stat st;
  require(fstat(fd, &st) == 0 && (size_t)st.st_size == size,
          "fstat size 4096");

  void *rw_map = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  require(rw_map != MAP_FAILED, "mmap rw MAP_SHARED");

  void *ro_map = mmap(NULL, size, PROT_READ, MAP_SHARED, fd, 0);
  require(ro_map != MAP_FAILED, "mmap ro MAP_SHARED");

  const char payload[] = "shm-memfd-seal-payload-0123456789";
  const size_t len = sizeof(payload) - 1;
  memcpy(rw_map, payload, len);
  require(memcmp(ro_map, payload, len) == 0, "MAP_SHARED ro sees rw write");

  char buf[64];
  memset(buf, 0, sizeof(buf));
  require(pread(fd, buf, len, 0) == (ssize_t)len, "pread memfd");
  require(memcmp(buf, payload, len) == 0, "pread matches MAP_SHARED write");

  require(munmap(ro_map, size) == 0, "munmap ro");
  require(munmap(rw_map, size) == 0, "munmap rw");

  const int want_seals = F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_SEAL;
  require(fcntl(fd, F_ADD_SEALS, want_seals) == 0, "F_ADD_SEALS");
  require(fcntl(fd, F_GET_SEALS) == want_seals, "F_GET_SEALS matches");

  require(ftruncate(fd, 2048) == -1 && errno == EPERM,
          "F_SEAL_SHRINK blocks shrink");
  require(ftruncate(fd, 8192) == -1 && errno == EPERM,
          "F_SEAL_GROW blocks grow");
  require(fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE) == -1 && errno == EPERM,
          "F_SEAL_SEAL blocks new seals");

  require(close(fd) == 0, "close memfd");

  printf("SHM_MEMFD_SEAL_ALL_OK\n");
  return 0;
}
