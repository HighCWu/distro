/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

struct raw_dirent64 {
  uint64_t d_ino;
  int64_t d_off;
  unsigned short d_reclen;
  unsigned char d_type;
  char d_name[];
};

static void check_cond(int cond, const char *msg) {
  if (!cond) {
    fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
    exit(1);
  }
}

int main(void) {
  char dir_tmpl[] = "/tmp/getdents64-dir-XXXXXX";
  char *dir = mkdtemp(dir_tmpl);
  check_cond(dir != NULL, "mkdtemp");

  char reg_path[PATH_MAX];
  char sub_path[PATH_MAX];
  char lnk_path[PATH_MAX];
  snprintf(reg_path, sizeof(reg_path), "%s/reg.txt", dir);
  snprintf(sub_path, sizeof(sub_path), "%s/subdir", dir);
  snprintf(lnk_path, sizeof(lnk_path), "%s/sym", dir);

  int rfd = open(reg_path, O_CREAT | O_EXCL | O_RDWR, 0644);
  check_cond(rfd >= 0, "create reg.txt");
  check_cond(mkdir(sub_path, 0755) == 0, "mkdir subdir");
  check_cond(symlink("reg.txt", lnk_path) == 0, "symlink sym");

  int dfd = open(dir, O_RDONLY | O_DIRECTORY);
  check_cond(dfd >= 0, "open dir");

  int saw_dot = 0, saw_dotdot = 0, saw_reg = 0, saw_sub = 0, saw_lnk = 0;
  char raw_buf[4096];
  for (;;) {
    long nread = syscall(SYS_getdents64, dfd, raw_buf, sizeof(raw_buf));
    check_cond(nread >= 0, "SYS_getdents64");
    if (nread == 0) {
      break;
    }
    long pos = 0;
    while (pos < nread) {
      struct raw_dirent64 *d = (struct raw_dirent64 *)(raw_buf + pos);
      check_cond(d->d_reclen >= 24, "valid d_reclen");
      if (strcmp(d->d_name, ".") == 0) {
        check_cond(d->d_type == DT_DIR || d->d_type == DT_UNKNOWN, ". DT_DIR");
        saw_dot = 1;
      } else if (strcmp(d->d_name, "..") == 0) {
        check_cond(d->d_type == DT_DIR || d->d_type == DT_UNKNOWN, ".. DT_DIR");
        saw_dotdot = 1;
      } else if (strcmp(d->d_name, "reg.txt") == 0) {
        check_cond(d->d_type == DT_REG || d->d_type == DT_UNKNOWN, "reg DT_REG");
        saw_reg = 1;
      } else if (strcmp(d->d_name, "subdir") == 0) {
        check_cond(d->d_type == DT_DIR || d->d_type == DT_UNKNOWN, "sub DT_DIR");
        saw_sub = 1;
      } else if (strcmp(d->d_name, "sym") == 0) {
        check_cond(d->d_type == DT_LNK || d->d_type == DT_UNKNOWN, "sym DT_LNK");
        saw_lnk = 1;
      }
      pos += d->d_reclen;
    }
  }
  check_cond(saw_dot && saw_dotdot && saw_reg && saw_sub && saw_lnk,
             "getdents64 saw all 5 entries");

  errno = 0;
  check_cond(syscall(SYS_getdents64, rfd, raw_buf, sizeof(raw_buf)) == -1 &&
                 errno == ENOTDIR,
             "getdents64 on regular fd returns ENOTDIR");
  errno = 0;
  check_cond(syscall(SYS_getdents64, -1, raw_buf, sizeof(raw_buf)) == -1 &&
                 errno == EBADF,
             "getdents64(-1) returns EBADF");
  close(dfd);
  close(rfd);

  DIR *dp = opendir(dir);
  check_cond(dp != NULL, "opendir");
  struct dirent *first = readdir(dp);
  check_cond(first != NULL, "readdir first");
  long saved_pos = telldir(dp);
  check_cond(saved_pos >= 0, "telldir");
  struct dirent *second = readdir(dp);
  check_cond(second != NULL, "readdir second");
  char second_name[256];
  snprintf(second_name, sizeof(second_name), "%s", second->d_name);

  seekdir(dp, saved_pos);
  struct dirent *replayed = readdir(dp);
  check_cond(replayed != NULL && strcmp(replayed->d_name, second_name) == 0,
             "seekdir/telldir replay matches second entry");
  closedir(dp);

  errno = 0;
  check_cond(opendir(reg_path) == NULL && errno == ENOTDIR,
             "opendir on regular file returns ENOTDIR");
  errno = 0;
  check_cond(fdopendir(-1) == NULL && errno == EBADF,
             "fdopendir(-1) returns EBADF");

  check_cond(unlink(lnk_path) == 0, "unlink sym");
  check_cond(rmdir(sub_path) == 0, "rmdir subdir");
  check_cond(unlink(reg_path) == 0, "unlink reg.txt");
  check_cond(rmdir(dir) == 0, "rmdir dir");

  printf("GETDENTS64_DIR_ALL_OK\n");
  return 0;
}
