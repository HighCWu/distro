/* SPDX-License-Identifier: MIT */
#define _POSIX_C_SOURCE 200809L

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
  char path[] = "/tmp/fsync-fdatasync-XXXXXX";
  int fd = mkstemp(path);
  check_cond(fd >= 0, "mkstemp");

  const char *part1 = "FSYNC_PAYLOAD_1;";
  size_t len1 = strlen(part1);
  check_cond(write(fd, part1, len1) == (ssize_t)len1, "write part1");
  check_cond(fsync(fd) == 0, "fsync regular file");

  const char *part2 = "FDATASYNC_PAYLOAD_2";
  size_t len2 = strlen(part2);
  check_cond(write(fd, part2, len2) == (ssize_t)len2, "write part2");
  check_cond(fdatasync(fd) == 0, "fdatasync regular file");

  char buf[64] = {0};
  size_t total = len1 + len2;
  check_cond(pread(fd, buf, total, 0) == (ssize_t)total, "pread read-back");
  check_cond(memcmp(buf, "FSYNC_PAYLOAD_1;FDATASYNC_PAYLOAD_2", total) == 0,
             "read-back content match");
  close(fd);

  int dirfd = open("/tmp", O_RDONLY | O_DIRECTORY);
  check_cond(dirfd >= 0, "open /tmp dirfd");
  check_cond(fsync(dirfd) == 0, "fsync directory fd");
  close(dirfd);

  errno = 0;
  check_cond(fsync(-1) == -1 && errno == EBADF, "fsync -1 returns EBADF");
  errno = 0;
  check_cond(fdatasync(-1) == -1 && errno == EBADF,
             "fdatasync -1 returns EBADF");

  int pfd[2];
  check_cond(pipe(pfd) == 0, "pipe");
  errno = 0;
  check_cond(fsync(pfd[1]) == -1 && (errno == EINVAL || errno == EROFS),
             "fsync pipe returns EINVAL/EROFS");
  errno = 0;
  check_cond(fdatasync(pfd[1]) == -1 && (errno == EINVAL || errno == EROFS),
             "fdatasync pipe returns EINVAL/EROFS");
  close(pfd[0]);
  close(pfd[1]);

  check_cond(unlink(path) == 0, "unlink");
  printf("FSYNC_FDATASYNC_ALL_OK\n");
  return 0;
}
