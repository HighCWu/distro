#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/inotify.h>
#include <sys/stat.h>
#include <unistd.h>

static int fail_errno(const char *msg) {
  fprintf(stderr, "FAIL: %s: %s (errno=%d)\n", msg, strerror(errno), errno);
  return 1;
}

int main(void) {
  const char *dir = "/tmp/inotify-fs-test";
  const char *path_a = "/tmp/inotify-fs-test/alpha.txt";
  const char *path_b = "/tmp/inotify-fs-test/beta.txt";
  int ifd, wd, fd;
  int seen_create = 0, seen_modify = 0, seen_from = 0, seen_to = 0,
      seen_delete = 0;
  uint32_t cookie_from = 0, cookie_to = 0;
  uint8_t buf[4096];

  if (mkdir("/tmp", 0755) != 0 && errno != EEXIST)
    return fail_errno("mkdir(/tmp)");
  unlink(path_a);
  unlink(path_b);
  if (mkdir(dir, 0755) != 0 && errno != EEXIST)
    return fail_errno("mkdir(dir)");

  ifd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
  if (ifd < 0)
    return fail_errno("inotify_init1");

  wd = inotify_add_watch(ifd, dir,
                         IN_CREATE | IN_MODIFY | IN_MOVED_FROM |
                         IN_MOVED_TO | IN_DELETE);
  if (wd < 0)
    return fail_errno("inotify_add_watch");

  fd = open(path_a, O_CREAT | O_RDWR | O_TRUNC | O_CLOEXEC, 0644);
  if (fd < 0)
    return fail_errno("open(alpha.txt)");
  if (write(fd, "fs-event-data", 13) != 13)
    return fail_errno("write(alpha.txt)");
  if (close(fd) != 0)
    return fail_errno("close(alpha.txt)");

  if (rename(path_a, path_b) != 0)
    return fail_errno("rename(alpha->beta)");
  if (unlink(path_b) != 0)
    return fail_errno("unlink(beta.txt)");

  while (!seen_create || !seen_modify || !seen_from || !seen_to ||
         !seen_delete) {
    struct pollfd pfd;
    int prc;
    ssize_t n;
    size_t off = 0;

    pfd.fd = ifd;
    pfd.events = POLLIN;
    pfd.revents = 0;
    do {
      prc = poll(&pfd, 1, 500);
    } while (prc == -1 && errno == EINTR);
    if (prc <= 0 || (pfd.revents & POLLIN) == 0) {
      fprintf(stderr, "FAIL: poll(inotify) prc=%d revents=0x%x (errno=%d)\n",
              prc, pfd.revents, errno);
      return 1;
    }

    n = read(ifd, buf, sizeof(buf));
    if (n < 0) {
      if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)
        continue;
      return fail_errno("read(inotify)");
    }

    while (off + sizeof(struct inotify_event) <= (size_t)n) {
      struct inotify_event ev;
      const char *name = "";
      memcpy(&ev, buf + off, sizeof(ev));
      if (ev.len > 0 && off + sizeof(ev) + ev.len <= (size_t)n)
        name = (const char *)(buf + off + sizeof(ev));

      if (ev.wd == wd) {
        if ((ev.mask & IN_CREATE) && strcmp(name, "alpha.txt") == 0)
          seen_create = 1;
        if ((ev.mask & IN_MODIFY) && strcmp(name, "alpha.txt") == 0)
          seen_modify = 1;
        if ((ev.mask & IN_MOVED_FROM) && strcmp(name, "alpha.txt") == 0) {
          seen_from = 1;
          cookie_from = ev.cookie;
        }
        if ((ev.mask & IN_MOVED_TO) && strcmp(name, "beta.txt") == 0) {
          seen_to = 1;
          cookie_to = ev.cookie;
        }
        if ((ev.mask & IN_DELETE) && strcmp(name, "beta.txt") == 0)
          seen_delete = 1;
      }
      off += sizeof(ev) + ev.len;
    }
  }

  if (cookie_from == 0 || cookie_from != cookie_to) {
    fprintf(stderr, "FAIL: rename cookie mismatch from=%u to=%u\n",
            cookie_from, cookie_to);
    return 1;
  }

  if (inotify_rm_watch(ifd, wd) != 0)
    return fail_errno("inotify_rm_watch");
  if (close(ifd) != 0)
    return fail_errno("close(ifd)");
  if (rmdir(dir) != 0)
    return fail_errno("rmdir(dir)");

  printf("INOTIFY_POLL_FS_EVENTS_ALL_OK\n");
  return 0;
}
