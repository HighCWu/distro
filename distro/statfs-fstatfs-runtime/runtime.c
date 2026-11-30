#define _GNU_SOURCE
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/statfs.h>
#include <unistd.h>

static void fail(const char *msg) {
  perror(msg);
  exit(1);
}

int main(void) {
  struct statfs sfs;
  if (statfs("/tmp", &sfs) != 0) {
    fail("statfs /tmp");
  }
  if (sfs.f_bsize <= 0 || sfs.f_namelen <= 0) {
    fprintf(stderr, "invalid /tmp statfs: bsize=%ld namelen=%ld\n",
            (long)sfs.f_bsize, (long)sfs.f_namelen);
    return 1;
  }

  char tmpl[] = "/tmp/statfs-fstatfs-XXXXXX";
  int fd = mkstemp(tmpl);
  if (fd < 0) {
    fail("mkstemp");
  }

  struct statfs ffs;
  if (fstatfs(fd, &ffs) != 0) {
    unlink(tmpl);
    close(fd);
    fail("fstatfs");
  }
  if (ffs.f_bsize <= 0 || ffs.f_namelen <= 0 || ffs.f_type == 0) {
    fprintf(stderr, "invalid fstatfs: type=%ld bsize=%ld namelen=%ld\n",
            (long)ffs.f_type, (long)ffs.f_bsize, (long)ffs.f_namelen);
    unlink(tmpl);
    close(fd);
    return 1;
  }

  struct statfs pfs;
  if (statfs(tmpl, &pfs) != 0) {
    unlink(tmpl);
    close(fd);
    fail("statfs file");
  }
  if (pfs.f_type != ffs.f_type || pfs.f_bsize != ffs.f_bsize ||
      pfs.f_namelen != ffs.f_namelen) {
    fprintf(stderr, "statfs/fstatfs mismatch\n");
    unlink(tmpl);
    close(fd);
    return 1;
  }

  close(fd);
  if (unlink(tmpl) != 0) {
    fail("unlink");
  }

  struct statfs efs;
  errno = 0;
  if (statfs("/tmp/nonexistent-statfs-probe-xyz", &efs) != -1 ||
      errno != ENOENT) {
    fprintf(stderr, "expected ENOENT for missing path, got errno=%d\n", errno);
    return 1;
  }

  errno = 0;
  if (fstatfs(-1, &efs) != -1 || errno != EBADF) {
    fprintf(stderr, "expected EBADF for fd -1, got errno=%d\n", errno);
    return 1;
  }

  printf("STATFS_FSTATFS_ALL_OK\n");
  return 0;
}
