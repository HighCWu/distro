#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int fail_errno(const char *msg) {
  fprintf(stderr, "FAIL: %s: %s (errno=%d)\n", msg, strerror(errno), errno);
  return 1;
}

static int is_wouldblock(int err) {
  return err == EAGAIN || err == EWOULDBLOCK;
}

static void init_flock(struct flock *fl, short type, off_t start, off_t len) {
  memset(fl, 0, sizeof(*fl));
  fl->l_type = type;
  fl->l_whence = SEEK_SET;
  fl->l_start = start;
  fl->l_len = len;
}

static int run_child_conflict(const char *path, const char *ppid_s) {
  pid_t expected_pid = (pid_t)strtol(ppid_s, NULL, 10);
  int fd = open(path, O_RDWR | O_CLOEXEC);
  struct flock fl, probe;

  if (fd < 0)
    return 10;

  errno = 0;
  if (flock(fd, LOCK_EX | LOCK_NB) != -1 || !is_wouldblock(errno))
    return 11;

  init_flock(&probe, F_WRLCK, 0, 32);
  if (fcntl(fd, F_GETLK, &probe) != 0)
    return 12;
  if (probe.l_type != F_WRLCK || probe.l_pid != expected_pid)
    return 13;

  init_flock(&fl, F_WRLCK, 0, 32);
  errno = 0;
  if (fcntl(fd, F_SETLK, &fl) != -1 || !is_wouldblock(errno))
    return 14;

  if (close(fd) != 0)
    return 15;
  return 0;
}

static int run_child_acquire(const char *path) {
  int fd = open(path, O_RDWR | O_CLOEXEC);
  struct flock fl;

  if (fd < 0)
    return 20;

  if (flock(fd, LOCK_EX | LOCK_NB) != 0)
    return 21;
  init_flock(&fl, F_WRLCK, 0, 32);
  if (fcntl(fd, F_SETLK, &fl) != 0)
    return 22;

  init_flock(&fl, F_UNLCK, 0, 32);
  if (fcntl(fd, F_SETLK, &fl) != 0)
    return 23;
  if (flock(fd, LOCK_UN) != 0)
    return 24;
  if (close(fd) != 0)
    return 25;
  return 0;
}

static int spawn_and_wait(const char *exe, char *const argv[],
                          const char *label) {
  pid_t pid = -1;
  int st = 0;
  int rc = posix_spawn(&pid, exe, NULL, NULL, argv, environ);
  if (rc != 0) {
    errno = rc;
    return fail_errno(label);
  }
  while (waitpid(pid, &st, 0) == -1 && errno == EINTR)
    ;
  if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) {
    fprintf(stderr, "FAIL: %s child exited status=0x%x\n", label, st);
    return 1;
  }
  return 0;
}

static int test_locks(const char *exe) {
  const char *path = "/tmp/flock_rlimit_test.dat";
  int fd, fd2;
  struct flock fl;
  char ppid_s[32];

  if (mkdir("/tmp", 0755) != 0 && errno != EEXIST)
    return fail_errno("mkdir(/tmp)");

  fd = open(path, O_CREAT | O_RDWR | O_TRUNC | O_CLOEXEC, 0644);
  if (fd < 0)
    return fail_errno("open(lock file)");
  if (write(fd, "LOCKDATA0123456789abcdef01234567", 32) != 32)
    return fail_errno("write(lock file)");

  if (flock(fd, LOCK_EX | LOCK_NB) != 0)
    return fail_errno("flock(LOCK_EX | LOCK_NB)");

  init_flock(&fl, F_WRLCK, 0, 32);
  if (fcntl(fd, F_SETLK, &fl) != 0)
    return fail_errno("fcntl(F_SETLK, F_WRLCK)");

  snprintf(ppid_s, sizeof(ppid_s), "%ld", (long)getpid());
  {
    char *argv_c[] = { (char *)exe, (char *)"--child-conflict",
                       (char *)path, ppid_s, NULL };
    if (spawn_and_wait(exe, argv_c, "conflict") != 0)
      return 1;
  }

  /* Release both locks and verify child can acquire them. */
  init_flock(&fl, F_UNLCK, 0, 32);
  if (fcntl(fd, F_SETLK, &fl) != 0)
    return fail_errno("fcntl(F_UNLCK)");
  if (flock(fd, LOCK_UN) != 0)
    return fail_errno("flock(LOCK_UN)");

  {
    char *argv_a[] = { (char *)exe, (char *)"--child-acquire",
                       (char *)path, NULL };
    if (spawn_and_wait(exe, argv_a, "acquire") != 0)
      return 1;
  }

  /* Shared flock coexistence across two open file descriptions. */
  fd2 = open(path, O_RDWR | O_CLOEXEC);
  if (fd2 < 0)
    return fail_errno("open(fd2)");
  if (flock(fd, LOCK_SH | LOCK_NB) != 0 || flock(fd2, LOCK_SH | LOCK_NB) != 0)
    return fail_errno("flock(LOCK_SH coexist)");
  if (flock(fd2, LOCK_UN) != 0 || flock(fd, LOCK_UN) != 0)
    return fail_errno("flock(LOCK_UN)");

  if (close(fd2) != 0 || close(fd) != 0 || unlink(path) != 0)
    return fail_errno("cleanup(locks)");
  return 0;
}

static int test_rlimit_rusage_prctl(void) {
  struct rlimit rl, lowered, cur;
  struct rusage ru;
  char name[16];

  if (getrlimit(RLIMIT_NOFILE, &rl) != 0)
    return fail_errno("getrlimit(RLIMIT_NOFILE)");
  if (rl.rlim_cur < 32 || rl.rlim_cur > rl.rlim_max) {
    fprintf(stderr, "FAIL: invalid RLIMIT_NOFILE cur=%llu max=%llu\n",
            (unsigned long long)rl.rlim_cur, (unsigned long long)rl.rlim_max);
    return 1;
  }

  lowered = rl;
  lowered.rlim_cur = (rl.rlim_cur > 128) ? 128 : (rl.rlim_cur - 1);
  if (setrlimit(RLIMIT_NOFILE, &lowered) != 0)
    return fail_errno("setrlimit(lowered)");
  if (getrlimit(RLIMIT_NOFILE, &cur) != 0 || cur.rlim_cur != lowered.rlim_cur)
    return fail_errno("getrlimit(after set)");
  if (setrlimit(RLIMIT_NOFILE, &rl) != 0)
    return fail_errno("setrlimit(restore)");

  memset(&ru, 0, sizeof(ru));
  if (getrusage(RUSAGE_SELF, &ru) != 0)
    return fail_errno("getrusage(RUSAGE_SELF)");
  if (ru.ru_utime.tv_sec < 0 || ru.ru_utime.tv_usec < 0 ||
      ru.ru_stime.tv_sec < 0 || ru.ru_stime.tv_usec < 0) {
    fprintf(stderr, "FAIL: negative getrusage time\n");
    return 1;
  }

  if (prctl(PR_SET_NAME, "flock-rlimit", 0UL, 0UL, 0UL) != 0)
    return fail_errno("prctl(PR_SET_NAME)");
  memset(name, 0, sizeof(name));
  if (prctl(PR_GET_NAME, name, 0UL, 0UL, 0UL) != 0 ||
      strcmp(name, "flock-rlimit") != 0) {
    fprintf(stderr, "FAIL: prctl(PR_GET_NAME) got '%s'\n", name);
    return 1;
  }

  return 0;
}

int main(int argc, char **argv) {
  const char *exe = (argc > 0 && argv[0]) ? argv[0] :
                    "/bin/flock-fcntl-lock-rlimit-runtime";

  if (argc >= 4 && strcmp(argv[1], "--child-conflict") == 0)
    return run_child_conflict(argv[2], argv[3]);
  if (argc >= 3 && strcmp(argv[1], "--child-acquire") == 0)
    return run_child_acquire(argv[2]);

  if (test_locks(exe) != 0)
    return 1;
  if (test_rlimit_rusage_prctl() != 0)
    return 1;
  printf("FLOCK_FCNTL_RLIMIT_ALL_OK\n");
  return 0;
}
