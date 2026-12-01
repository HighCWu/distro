#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static void fail(const char *msg) {
  perror(msg);
  exit(1);
}

int main(void) {
  char tmpl[] = "/tmp/fchmodat-fchownat-XXXXXX";
  int fd = mkstemp(tmpl);
  if (fd < 0) {
    fail("mkstemp");
  }
  close(fd);

  const char *slash = strrchr(tmpl, '/');
  const char *base = slash ? slash + 1 : tmpl;

  int dirfd = open("/tmp", O_RDONLY | O_DIRECTORY);
  if (dirfd < 0) {
    unlink(tmpl);
    fail("open /tmp");
  }

  if (fchmodat(AT_FDCWD, tmpl, 0640, 0) != 0) {
    close(dirfd);
    unlink(tmpl);
    fail("fchmodat 0640");
  }

  struct stat st;
  if (fstatat(AT_FDCWD, tmpl, &st, 0) != 0) {
    close(dirfd);
    unlink(tmpl);
    fail("fstatat 0640");
  }
  if ((st.st_mode & 0777) != 0640) {
    fprintf(stderr, "expected mode 0640, got 0%o\n", (unsigned)(st.st_mode & 0777));
    close(dirfd);
    unlink(tmpl);
    return 1;
  }

  if (fchmodat(dirfd, base, 0750, 0) != 0) {
    close(dirfd);
    unlink(tmpl);
    fail("fchmodat dirfd 0750");
  }
  if (fstatat(dirfd, base, &st, 0) != 0) {
    close(dirfd);
    unlink(tmpl);
    fail("fstatat dirfd 0750");
  }
  if ((st.st_mode & 0777) != 0750) {
    fprintf(stderr, "expected mode 0750, got 0%o\n", (unsigned)(st.st_mode & 0777));
    close(dirfd);
    unlink(tmpl);
    return 1;
  }

  if (faccessat(dirfd, base, R_OK | W_OK | X_OK, 0) != 0) {
    close(dirfd);
    unlink(tmpl);
    fail("faccessat RWX");
  }
  if (access(tmpl, F_OK | R_OK | X_OK) != 0) {
    close(dirfd);
    unlink(tmpl);
    fail("access F_OK|R_OK|X_OK");
  }

  if (fchownat(dirfd, base, getuid(), getgid(), 0) != 0) {
    close(dirfd);
    unlink(tmpl);
    fail("fchownat self");
  }

  if (fchmodat(dirfd, base, 0444, 0) != 0) {
    close(dirfd);
    unlink(tmpl);
    fail("fchmodat 0444");
  }
  if (fstatat(dirfd, base, &st, 0) != 0 || (st.st_mode & 0777) != 0444) {
    fprintf(stderr, "expected mode 0444\n");
    close(dirfd);
    unlink(tmpl);
    return 1;
  }
  if (faccessat(dirfd, base, R_OK, 0) != 0) {
    close(dirfd);
    unlink(tmpl);
    fail("faccessat R_OK");
  }

  close(dirfd);
  if (unlink(tmpl) != 0) {
    fail("unlink");
  }

  const char *missing = "/tmp/nonexistent-fchmodat-xyz";
  errno = 0;
  if (fchmodat(AT_FDCWD, missing, 0644, 0) != -1 || errno != ENOENT) {
    fprintf(stderr, "fchmodat ENOENT failed: errno=%d\n", errno);
    return 1;
  }
  errno = 0;
  if (fstatat(AT_FDCWD, missing, &st, 0) != -1 || errno != ENOENT) {
    fprintf(stderr, "fstatat ENOENT failed: errno=%d\n", errno);
    return 1;
  }
  errno = 0;
  if (faccessat(AT_FDCWD, missing, F_OK, 0) != -1 || errno != ENOENT) {
    fprintf(stderr, "faccessat ENOENT failed: errno=%d\n", errno);
    return 1;
  }

  errno = 0;
  if (fchmodat(-1, "rel-missing", 0644, 0) != -1 || errno != EBADF) {
    fprintf(stderr, "fchmodat EBADF failed: errno=%d\n", errno);
    return 1;
  }
  errno = 0;
  if (fstatat(-1, "rel-missing", &st, 0) != -1 || errno != EBADF) {
    fprintf(stderr, "fstatat EBADF failed: errno=%d\n", errno);
    return 1;
  }
  errno = 0;
  if (faccessat(-1, "rel-missing", F_OK, 0) != -1 || errno != EBADF) {
    fprintf(stderr, "faccessat EBADF failed: errno=%d\n", errno);
    return 1;
  }

  printf("FCHMODAT_FCHOWNAT_ALL_OK\n");
  return 0;
}
