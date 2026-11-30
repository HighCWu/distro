#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

static void fail(const char *msg) {
  perror(msg);
  exit(1);
}

int main(void) {
  char tmpl[] = "/tmp/utimensat-mtime-XXXXXX";
  int fd = mkstemp(tmpl);
  if (fd < 0) {
    fail("mkstemp");
  }

  struct timespec ts1[2] = {
      {.tv_sec = 1700000100, .tv_nsec = 123456000},
      {.tv_sec = 1700000200, .tv_nsec = 654321000},
  };
  if (utimensat(AT_FDCWD, tmpl, ts1, 0) != 0) {
    unlink(tmpl);
    close(fd);
    fail("utimensat exact");
  }

  struct stat st;
  if (stat(tmpl, &st) != 0) {
    unlink(tmpl);
    close(fd);
    fail("stat after utimensat");
  }
  if (st.st_atim.tv_sec != 1700000100 || st.st_atim.tv_nsec != 123456000 ||
      st.st_mtim.tv_sec != 1700000200 || st.st_mtim.tv_nsec != 654321000) {
    fprintf(stderr, "utimensat mismatch: atim=%ld.%09ld mtim=%ld.%09ld\n",
            (long)st.st_atim.tv_sec, (long)st.st_atim.tv_nsec,
            (long)st.st_mtim.tv_sec, (long)st.st_mtim.tv_nsec);
    unlink(tmpl);
    close(fd);
    return 1;
  }

  /* UTIME_OMIT on atime preserves 1700000100; explicit mtime updates to 1700000300. */
  struct timespec ts2[2] = {
      {.tv_sec = 0, .tv_nsec = UTIME_OMIT},
      {.tv_sec = 1700000300, .tv_nsec = 111222000},
  };
  if (futimens(fd, ts2) != 0) {
    unlink(tmpl);
    close(fd);
    fail("futimens UTIME_OMIT");
  }
  if (fstat(fd, &st) != 0) {
    unlink(tmpl);
    close(fd);
    fail("fstat after futimens");
  }
  if (st.st_atim.tv_sec != 1700000100 || st.st_atim.tv_nsec != 123456000 ||
      st.st_mtim.tv_sec != 1700000300 || st.st_mtim.tv_nsec != 111222000) {
    fprintf(stderr, "futimens UTIME_OMIT mismatch\n");
    unlink(tmpl);
    close(fd);
    return 1;
  }

  /* UTIME_NOW sets both timestamps to current wall-clock time (> 1700000300). */
  struct timespec ts_now[2] = {
      {.tv_sec = 0, .tv_nsec = UTIME_NOW},
      {.tv_sec = 0, .tv_nsec = UTIME_NOW},
  };
  if (utimensat(AT_FDCWD, tmpl, ts_now, 0) != 0) {
    unlink(tmpl);
    close(fd);
    fail("utimensat UTIME_NOW");
  }
  if (fstat(fd, &st) != 0) {
    unlink(tmpl);
    close(fd);
    fail("fstat after UTIME_NOW");
  }
  if (st.st_atim.tv_sec <= 1700000300 || st.st_mtim.tv_sec <= 1700000300) {
    fprintf(stderr, "UTIME_NOW did not advance timestamps: atim=%ld mtim=%ld\n",
            (long)st.st_atim.tv_sec, (long)st.st_mtim.tv_sec);
    unlink(tmpl);
    close(fd);
    return 1;
  }

  close(fd);
  if (unlink(tmpl) != 0) {
    fail("unlink");
  }

  errno = 0;
  if (utimensat(AT_FDCWD, "/tmp/nonexistent-utimensat-xyz", ts1, 0) != -1 ||
      errno != ENOENT) {
    fprintf(stderr, "expected ENOENT, got errno=%d\n", errno);
    return 1;
  }

  errno = 0;
  if (futimens(-1, ts1) != -1 || errno != EBADF) {
    fprintf(stderr, "expected EBADF, got errno=%d\n", errno);
    return 1;
  }

  printf("UTIMENSAT_MTIME_ALL_OK\n");
  return 0;
}
