/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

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
  char dir_tmpl[] = "/tmp/statx-fstatat-XXXXXX";
  char *dir = mkdtemp(dir_tmpl);
  check_cond(dir != NULL, "mkdtemp");

  char reg_path[PATH_MAX];
  char lnk_path[PATH_MAX];
  snprintf(reg_path, sizeof(reg_path), "%s/target.bin", dir);
  snprintf(lnk_path, sizeof(lnk_path), "%s/link.bin", dir);

  int fd = open(reg_path, O_CREAT | O_EXCL | O_RDWR, 0640);
  check_cond(fd >= 0, "open target");
  const char *data = "STATX_PAYLOAD_BYTES";
  size_t dlen = strlen(data);
  check_cond(write(fd, data, dlen) == (ssize_t)dlen, "write target");
  close(fd);

  check_cond(symlink(reg_path, lnk_path) == 0, "symlink");

  struct statx sx_follow;
  memset(&sx_follow, 0, sizeof(sx_follow));
  check_cond(statx(AT_FDCWD, lnk_path, 0, STATX_BASIC_STATS, &sx_follow) == 0,
             "statx follow symlink");
  check_cond(S_ISREG(sx_follow.stx_mode), "statx follow is S_ISREG");
  check_cond(sx_follow.stx_size == dlen, "statx follow stx_size");
  check_cond((sx_follow.stx_mode & 0777) == 0640, "statx follow mode 0640");

  struct statx sx_nofollow;
  memset(&sx_nofollow, 0, sizeof(sx_nofollow));
  check_cond(statx(AT_FDCWD, lnk_path, AT_SYMLINK_NOFOLLOW,
                   STATX_BASIC_STATS, &sx_nofollow) == 0,
             "statx AT_SYMLINK_NOFOLLOW");
  check_cond(S_ISLNK(sx_nofollow.stx_mode), "statx nofollow is S_ISLNK");
  check_cond(sx_nofollow.stx_size == strlen(reg_path),
             "statx nofollow stx_size == target path len");

  struct stat st_follow;
  check_cond(fstatat(AT_FDCWD, lnk_path, &st_follow, 0) == 0,
             "fstatat follow");
  check_cond(S_ISREG(st_follow.st_mode) && (size_t)st_follow.st_size == dlen,
             "fstatat follow matches statx");

  struct stat st_nofollow;
  check_cond(fstatat(AT_FDCWD, lnk_path, &st_nofollow, AT_SYMLINK_NOFOLLOW) == 0,
             "fstatat AT_SYMLINK_NOFOLLOW");
  check_cond(S_ISLNK(st_nofollow.st_mode), "fstatat nofollow is S_ISLNK");

  errno = 0;
  check_cond(statx(AT_FDCWD, "/tmp/nonexistent-statx-xyz", 0,
                   STATX_BASIC_STATS, &sx_follow) == -1 && errno == ENOENT,
             "statx missing returns ENOENT");

  char under_reg[PATH_MAX];
  snprintf(under_reg, sizeof(under_reg), "%s/child", reg_path);
  errno = 0;
  check_cond(statx(AT_FDCWD, under_reg, 0,
                   STATX_BASIC_STATS, &sx_follow) == -1 && errno == ENOTDIR,
             "statx non-dir prefix returns ENOTDIR");
  errno = 0;
  check_cond(fstatat(AT_FDCWD, under_reg, &st_follow, 0) == -1 &&
                 errno == ENOTDIR,
             "fstatat non-dir prefix returns ENOTDIR");

  check_cond(unlink(lnk_path) == 0, "unlink link");
  check_cond(unlink(reg_path) == 0, "unlink target");
  check_cond(rmdir(dir) == 0, "rmdir");

  printf("STATX_FSTATAT_ALL_OK\n");
  return 0;
}
