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
  char path[] = "/tmp/preadv-pwritev-XXXXXX";
  int fd = mkstemp(path);
  check_cond(fd >= 0, "mkstemp");

  const char *hdr = "HEAD:";
  check_cond(write(fd, hdr, 5) == 5, "initial write");
  off_t cur = lseek(fd, 0, SEEK_CUR);
  check_cond(cur == 5, "initial offset == 5");

  char part_a[] = "ALPHA-";
  char part_b[] = "BETA-";
  char part_c[] = "GAMMA";
  struct iovec wvec[3] = {
      {.iov_base = part_a, .iov_len = 6},
      {.iov_base = part_b, .iov_len = 5},
      {.iov_base = part_c, .iov_len = 5},
  };
  ssize_t nw = pwritev(fd, wvec, 3, 16);
  check_cond(nw == 16, "pwritev 3 iovecs == 16");
  check_cond(lseek(fd, 0, SEEK_CUR) == 5, "pwritev preserved offset 5");

  char r1[6] = {0}, r2[5] = {0}, r3[5] = {0};
  struct iovec rvec[3] = {
      {.iov_base = r1, .iov_len = 6},
      {.iov_base = r2, .iov_len = 5},
      {.iov_base = r3, .iov_len = 5},
  };
  ssize_t nr = preadv(fd, rvec, 3, 16);
  check_cond(nr == 16, "preadv 3 iovecs == 16");
  check_cond(lseek(fd, 0, SEEK_CUR) == 5, "preadv preserved offset 5");
  check_cond(memcmp(r1, "ALPHA-", 6) == 0, "r1 ALPHA-");
  check_cond(memcmp(r2, "BETA-", 5) == 0, "r2 BETA-");
  check_cond(memcmp(r3, "GAMMA", 5) == 0, "r3 GAMMA");

  char hole[11] = {0};
  struct iovec hvec[1] = {{.iov_base = hole, .iov_len = sizeof(hole)}};
  check_cond(preadv(fd, hvec, 1, 5) == (ssize_t)sizeof(hole), "preadv hole");
  for (size_t i = 0; i < sizeof(hole); i++) {
    check_cond(hole[i] == 0, "hole zero-filled");
  }

  errno = 0;
  check_cond(preadv(fd, rvec, 3, -1) == -1 && errno == EINVAL,
             "preadv negative offset returns EINVAL");
  errno = 0;
  check_cond(pwritev(fd, wvec, 3, -1) == -1 && errno == EINVAL,
             "pwritev negative offset returns EINVAL");

  errno = 0;
  check_cond(preadv(-1, rvec, 1, 0) == -1 && errno == EBADF,
             "preadv -1 returns EBADF");
  errno = 0;
  check_cond(pwritev(-1, wvec, 1, 0) == -1 && errno == EBADF,
             "pwritev -1 returns EBADF");

  int pfd[2];
  check_cond(pipe(pfd) == 0, "pipe");
  errno = 0;
  check_cond(preadv(pfd[0], rvec, 1, 0) == -1 && errno == ESPIPE,
             "preadv on pipe returns ESPIPE");
  errno = 0;
  check_cond(pwritev(pfd[1], wvec, 1, 0) == -1 && errno == ESPIPE,
             "pwritev on pipe returns ESPIPE");
  close(pfd[0]);
  close(pfd[1]);

  close(fd);
  check_cond(unlink(path) == 0, "unlink");
  printf("PREADV_PWRITEV_ALL_OK\n");
  return 0;
}
