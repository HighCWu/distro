/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/uio.h>
#include <unistd.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  char path[] = "/tmp/pread-pwrite-off-XXXXXX";
  int fd = mkstemp(path);
  check_cond(fd >= 0, "mkstemp");

  check_cond(write(fd, "0123456789", 10) == 10, "write 10 bytes");
  check_cond(lseek(fd, 3, SEEK_SET) == 3, "lseek to 3");

  check_cond(pwrite(fd, "XYZ", 3, 20) == 3, "pwrite at off=20");
  check_cond(lseek(fd, 0, SEEK_CUR) == 3, "pwrite preserved offset 3");

  char pbuf[4] = {0};
  check_cond(pread(fd, pbuf, 3, 20) == 3 && memcmp(pbuf, "XYZ", 3) == 0,
             "pread at off=20");
  check_cond(lseek(fd, 0, SEEK_CUR) == 3, "pread preserved offset 3");

  char a[] = "AA", b[] = "BBB";
  struct iovec wv[2] = {
      {.iov_base = a, .iov_len = 2},
      {.iov_base = b, .iov_len = 3},
  };
  check_cond(pwritev(fd, wv, 2, 32) == 5, "pwritev at off=32");
  check_cond(lseek(fd, 0, SEEK_CUR) == 3, "pwritev preserved offset 3");

  char r1[2] = {0}, r2[3] = {0};
  struct iovec rv[2] = {
      {.iov_base = r1, .iov_len = 2},
      {.iov_base = r2, .iov_len = 3},
  };
  check_cond(preadv(fd, rv, 2, 32) == 5, "preadv at off=32");
  check_cond(memcmp(r1, "AA", 2) == 0 && memcmp(r2, "BBB", 3) == 0,
             "preadv content match");
  check_cond(lseek(fd, 0, SEEK_CUR) == 3, "preadv preserved offset 3");

  errno = 0;
  check_cond(pread(fd, pbuf, 3, -1) == -1 && errno == EINVAL,
             "pread(-1 off) returns EINVAL");
  errno = 0;
  check_cond(pwrite(fd, "Q", 1, -1) == -1 && errno == EINVAL,
             "pwrite(-1 off) returns EINVAL");
  errno = 0;
  check_cond(preadv(-1, rv, 1, 0) == -1 && errno == EBADF,
             "preadv(-1 fd) returns EBADF");
  errno = 0;
  check_cond(pwritev(-1, wv, 1, 0) == -1 && errno == EBADF,
             "pwritev(-1 fd) returns EBADF");

  close(fd);
  check_cond(unlink(path) == 0, "unlink");
  printf("PREAD_PWRITE_OFFSET_ALL_OK\n");
  return 0;
}
