/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  char path[] = "/tmp/dup-dup2-dup3-XXXXXX";
  int fd = mkstemp(path);
  check_cond(fd >= 0, "mkstemp");

  const char *msg = "DUP_SHARED_OFFSET_PAYLOAD";
  size_t len = strlen(msg);
  check_cond(write(fd, msg, len) == (ssize_t)len, "write seed");

  int d1 = dup(fd);
  check_cond(d1 >= 0 && d1 != fd, "dup returns distinct fd");
  check_cond((fcntl(d1, F_GETFD) & FD_CLOEXEC) == 0,
             "dup clears FD_CLOEXEC");

  check_cond(lseek(d1, 4, SEEK_SET) == 4, "lseek on dup fd");
  check_cond(lseek(fd, 0, SEEK_CUR) == 4,
             "dup shares open file description offset");

  int target_fd = d1 + 10;
  int d2 = dup2(fd, target_fd);
  check_cond(d2 == target_fd, "dup2 returns target_fd");
  check_cond((fcntl(d2, F_GETFD) & FD_CLOEXEC) == 0,
             "dup2 clears FD_CLOEXEC");
  check_cond(dup2(d2, d2) == d2, "dup2(fd, fd) returns fd");

  int clo_fd = target_fd + 1;
  int d3 = dup3(fd, clo_fd, O_CLOEXEC);
  check_cond(d3 == clo_fd, "dup3 O_CLOEXEC returns clo_fd");
  check_cond((fcntl(d3, F_GETFD) & FD_CLOEXEC) != 0,
             "dup3 sets FD_CLOEXEC");

  char buf[32] = {0};
  check_cond(pread(d3, buf, len, 0) == (ssize_t)len &&
                 memcmp(buf, msg, len) == 0,
             "dup3 fd reads seed");

  errno = 0;
  check_cond(dup3(fd, fd, 0) == -1 && errno == EINVAL,
             "dup3(fd, fd, 0) returns EINVAL");
  errno = 0;
  check_cond(dup3(fd, clo_fd, 0x1234) == -1 && errno == EINVAL,
             "dup3 invalid flags returns EINVAL");
  errno = 0;
  check_cond(dup(-1) == -1 && errno == EBADF, "dup(-1) returns EBADF");
  errno = 0;
  check_cond(dup2(-1, target_fd) == -1 && errno == EBADF,
             "dup2(-1, target) returns EBADF");
  errno = 0;
  check_cond(dup3(-1, clo_fd, 0) == -1 && errno == EBADF,
             "dup3(-1, target, 0) returns EBADF");

  close(d3);
  close(d2);
  close(d1);
  close(fd);
  check_cond(unlink(path) == 0, "unlink");

  printf("DUP_DUP2_DUP3_ALL_OK\n");
  return 0;
}
