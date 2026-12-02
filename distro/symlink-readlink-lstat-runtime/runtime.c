/* SPDX-License-Identifier: MIT */
#define _POSIX_C_SOURCE 200809L

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  char dir_tmpl[] = "/tmp/symlink-lstat-XXXXXX";
  char *dir = mkdtemp(dir_tmpl);
  check_cond(dir != NULL, "mkdtemp");

  char target[PATH_MAX];
  char linkp[PATH_MAX];
  snprintf(target, sizeof(target), "%s/target.txt", dir);
  snprintf(linkp, sizeof(linkp), "%s/alias.txt", dir);

  int fd = open(target, O_CREAT | O_EXCL | O_RDWR, 0644);
  check_cond(fd >= 0, "open target");
  const char *payload = "SYMLINK_PAYLOAD";
  size_t plen = strlen(payload);
  check_cond(write(fd, payload, plen) == (ssize_t)plen, "write target");
  close(fd);

  check_cond(symlink(target, linkp) == 0, "symlink");

  struct stat lst;
  check_cond(lstat(linkp, &lst) == 0, "lstat symlink");
  check_cond(S_ISLNK(lst.st_mode), "lstat reports S_ISLNK");
  check_cond((size_t)lst.st_size == strlen(target),
             "lstat st_size == target len");

  struct stat st;
  check_cond(stat(linkp, &st) == 0, "stat through symlink");
  check_cond(S_ISREG(st.st_mode), "stat reports S_ISREG");
  check_cond((size_t)st.st_size == plen, "stat st_size == payload len");

  char buf[PATH_MAX];
  ssize_t rlen = readlink(linkp, buf, sizeof(buf) - 1);
  check_cond(rlen == (ssize_t)strlen(target), "readlink length");
  buf[rlen] = '\0';
  check_cond(strcmp(buf, target) == 0, "readlink content matches target");

  errno = 0;
  check_cond(symlink(target, linkp) == -1 && errno == EEXIST,
             "symlink existing link returns EEXIST");
  errno = 0;
  check_cond(readlink(target, buf, sizeof(buf)) == -1 && errno == EINVAL,
             "readlink on regular file returns EINVAL");
  errno = 0;
  check_cond(lstat("/tmp/nonexistent-symlink-xyz", &lst) == -1 &&
                 errno == ENOENT,
             "lstat missing path returns ENOENT");

  check_cond(unlink(linkp) == 0, "unlink symlink");
  check_cond(unlink(target) == 0, "unlink target");
  check_cond(rmdir(dir) == 0, "rmdir");

  printf("SYMLINK_READLINK_LSTAT_ALL_OK\n");
  return 0;
}
