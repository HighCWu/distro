/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#ifndef FALLOC_FL_KEEP_SIZE
#define FALLOC_FL_KEEP_SIZE 0x01
#endif
#ifndef FALLOC_FL_PUNCH_HOLE
#define FALLOC_FL_PUNCH_HOLE 0x02
#endif

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  char path[] = "/tmp/fallocate-ftrunc-XXXXXX";
  int fd = mkstemp(path);
  check_cond(fd >= 0, "mkstemp");

  check_cond(posix_fallocate(fd, 0, 8192) == 0, "posix_fallocate 8192");
  struct stat st;
  check_cond(fstat(fd, &st) == 0 && st.st_size == 8192,
             "st_size == 8192 after posix_fallocate");

  const char *tag = "FALLOC_TAG";
  size_t tlen = strlen(tag);
  check_cond(pwrite(fd, tag, tlen, 0) == (ssize_t)tlen, "pwrite tag");

  int frc = fallocate(fd, FALLOC_FL_KEEP_SIZE, 8192, 4096);
  check_cond(frc == 0 || (frc == -1 && errno == EOPNOTSUPP),
             "fallocate FALLOC_FL_KEEP_SIZE");
  if (frc == 0) {
    check_cond(fstat(fd, &st) == 0 && st.st_size == 8192,
               "FALLOC_FL_KEEP_SIZE kept st_size == 8192");
  }

  int phrc = fallocate(fd, FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE, 0, 4);
  check_cond(phrc == 0 || (phrc == -1 && errno == EOPNOTSUPP),
             "fallocate FALLOC_FL_PUNCH_HOLE");
  if (phrc == 0) {
    uint8_t zbuf[4] = {1, 1, 1, 1};
    check_cond(pread(fd, zbuf, 4, 0) == 4 &&
                   zbuf[0] == 0 && zbuf[1] == 0 && zbuf[2] == 0 && zbuf[3] == 0,
               "punched hole reads zeros");
  }

  check_cond(ftruncate(fd, 2048) == 0, "ftruncate shrink 2048");
  check_cond(fstat(fd, &st) == 0 && st.st_size == 2048,
             "st_size == 2048 after ftruncate");

  check_cond(posix_fallocate(fd, 2048, 4096) == 0,
             "posix_fallocate extend to 6144");
  check_cond(fstat(fd, &st) == 0 && st.st_size == 6144,
             "st_size == 6144 after posix_fallocate");

  errno = 0;
  check_cond(fallocate(-1, 0, 0, 4096) == -1 && errno == EBADF,
             "fallocate(-1) returns EBADF");
  check_cond(posix_fallocate(-1, 0, 4096) == EBADF,
             "posix_fallocate(-1) returns EBADF");
  check_cond(posix_fallocate(fd, -1, 4096) == EINVAL,
             "posix_fallocate negative offset returns EINVAL");
  errno = 0;
  check_cond(ftruncate(fd, -1) == -1 && errno == EINVAL,
             "ftruncate negative len returns EINVAL");

  close(fd);
  check_cond(unlink(path) == 0, "unlink");

  printf("FALLOCATE_FTRUNCATE_ALL_OK\n");
  return 0;
}
