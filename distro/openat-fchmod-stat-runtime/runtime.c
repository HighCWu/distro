#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "openat-fchmod-stat-runtime: %s (errno=%d: %s)\n", what,
          errno, strerror(errno));
  exit(1);
}

static void write_exact(int fd, const void *buf, size_t len, const char *what) {
  const char *p = (const char *)buf;
  size_t done = 0;
  while (done < len) {
    ssize_t n = write(fd, p + done, len - done);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    require(n > 0, what);
    done += (size_t)n;
  }
}

static void pread_exact(int fd, void *buf, size_t len, off_t off,
                        const char *what) {
  char *p = (char *)buf;
  size_t done = 0;
  while (done < len) {
    ssize_t n = pread(fd, p + done, len - done, off + (off_t)done);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    require(n > 0, what);
    done += (size_t)n;
  }
}

int main(void) {
  char root[128];
  snprintf(root, sizeof(root), "/tmp/openat-fchmod-%ld", (long)getpid());
  require(mkdir(root, 0755) == 0, "mkdir root");

  int root_dfd = open(root, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  require(root_dfd >= 0, "open root_dfd");
  require((fcntl(root_dfd, F_GETFD) & FD_CLOEXEC) != 0, "root_dfd cloexec");

  require(mkdirat(root_dfd, "sub", 0755) == 0, "mkdirat sub");
  int sub_dfd = openat(root_dfd, "sub", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  require(sub_dfd >= 0, "openat sub_dfd");

  int ffd = openat(sub_dfd, "item.dat",
                   O_CREAT | O_RDWR | O_TRUNC | O_CLOEXEC, 0600);
  require(ffd >= 0, "openat item.dat");

  const char payload[] = "openat-fchmod-payload-1234";
  const size_t plen = sizeof(payload) - 1;
  write_exact(ffd, payload, plen, "write payload");

  require(fchmod(ffd, 0640) == 0, "fchmod 0640");
  struct stat st1;
  require(fstat(ffd, &st1) == 0, "fstat 0640");
  require((st1.st_mode & 0777) == 0640, "fstat mode == 0640");
  require((size_t)st1.st_size == plen, "fstat size matches");

  struct stat st2;
  require(fstatat(sub_dfd, "item.dat", &st2, 0) == 0, "fstatat sub_dfd");
  require(st2.st_ino == st1.st_ino && (st2.st_mode & 0777) == 0640,
          "fstatat matches inode and mode");

  require(fchmod(ffd, 0644) == 0, "fchmod 0644");
  struct stat st3;
  require(fstatat(root_dfd, "sub/item.dat", &st3, 0) == 0,
          "fstatat root_dfd relative");
  require((st3.st_mode & 0777) == 0644 && (size_t)st3.st_size == plen,
          "fstatat mode == 0644");

  char buf[64];
  memset(buf, 0, sizeof(buf));
  pread_exact(ffd, buf, plen, 0, "pread ffd");
  require(memcmp(buf, payload, plen) == 0, "pread ffd matches");
  require(close(ffd) == 0, "close ffd");

  int rfd = openat(sub_dfd, "item.dat", O_RDONLY | O_CLOEXEC);
  require(rfd >= 0, "re-openat item.dat");
  memset(buf, 0, sizeof(buf));
  pread_exact(rfd, buf, plen, 0, "pread rfd");
  require(memcmp(buf, payload, plen) == 0, "pread rfd matches");
  require(close(rfd) == 0, "close rfd");

  require(unlinkat(sub_dfd, "item.dat", 0) == 0, "unlinkat item.dat");
  require(fstatat(sub_dfd, "item.dat", &st1, 0) == -1 && errno == ENOENT,
          "item.dat removed");

  require(close(sub_dfd) == 0, "close sub_dfd");
  require(unlinkat(root_dfd, "sub", AT_REMOVEDIR) == 0, "unlinkat sub dir");
  require(fstatat(root_dfd, "sub", &st1, 0) == -1 && errno == ENOENT,
          "sub dir removed");
  require(close(root_dfd) == 0, "close root_dfd");
  require(rmdir(root) == 0, "rmdir root");

  printf("OPENAT_FCHMOD_STAT_ALL_OK\n");
  return 0;
}
