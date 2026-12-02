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
  char path[] = "/tmp/syncfs-fsync-XXXXXX";
  int fd = mkstemp(path);
  check_cond(fd >= 0, "mkstemp");

  const char *p1 = "SYNCFS_FIRST_";
  const char *p2 = "FDATASYNC_SECOND";
  check_cond(write(fd, p1, strlen(p1)) == (ssize_t)strlen(p1), "write p1");
  check_cond(fsync(fd) == 0, "fsync regular file");

  check_cond(write(fd, p2, strlen(p2)) == (ssize_t)strlen(p2), "write p2");
  check_cond(fdatasync(fd) == 0, "fdatasync regular file");
  check_cond(syncfs(fd) == 0, "syncfs regular file");

  char buf[64] = {0};
  size_t total = strlen(p1) + strlen(p2);
  check_cond(pread(fd, buf, total, 0) == (ssize_t)total, "pread verify");
  check_cond(memcmp(buf, "SYNCFS_FIRST_FDATASYNC_SECOND", total) == 0,
             "read-back content match");
  close(fd);

  int dirfd = open("/tmp", O_RDONLY | O_DIRECTORY);
  check_cond(dirfd >= 0, "open /tmp dirfd");
  check_cond(fsync(dirfd) == 0, "fsync dirfd");
  check_cond(syncfs(dirfd) == 0, "syncfs dirfd");
  close(dirfd);

  errno = 0;
  check_cond(fsync(-1) == -1 && errno == EBADF, "fsync(-1) returns EBADF");
  errno = 0;
  check_cond(fdatasync(-1) == -1 && errno == EBADF,
             "fdatasync(-1) returns EBADF");
  errno = 0;
  check_cond(syncfs(-1) == -1 && errno == EBADF, "syncfs(-1) returns EBADF");

  int pfd[2];
  check_cond(pipe(pfd) == 0, "pipe");
  errno = 0;
  check_cond(fsync(pfd[1]) == -1 && (errno == EINVAL || errno == EROFS),
             "fsync pipe returns EINVAL/EROFS");
  close(pfd[0]);
  close(pfd[1]);

  check_cond(unlink(path) == 0, "unlink");
  printf("SYNCFS_FSYNC_ALL_OK\n");
  return 0;
}
