#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

static const size_t FILE_WORDS = 65536U;
static const off_t LARGE_OFF = (off_t)64 * 1024 * 1024;
static const uint32_t LARGE_MAGIC = 0xD00DFEEDu;

static void require(int ok, const char *what) {
  if (ok) {
    return;
  }
  fprintf(stderr, "ext4-large-read-coherence-runtime: %s (errno=%d: %s)\n",
          what, errno, strerror(errno));
  exit(1);
}

static pid_t do_fork(void) {
#ifdef __wasm__
  return (pid_t)syscall(SYS_clone, (long)SIGCHLD, 0L, 0L, 0L, 0L);
#else
  return fork();
#endif
}

static uint32_t pattern_word(uint32_t file_idx, size_t word_idx) {
  return 0xA0000000U ^ (file_idx << 20) ^ (uint32_t)word_idx;
}

static void write_all(int fd, const void *buf, size_t len, const char *what) {
  const char *p = (const char *)buf;
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, p + off, len - off);
    if (n < 0 && errno == EINTR) {
      continue;
    }
    require(n > 0, what);
    off += (size_t)n;
  }
}

static void verify_file_seq_and_rand(const char *path, uint32_t file_idx) {
  struct stat st;
  require(stat(path, &st) == 0 && S_ISREG(st.st_mode), "stat target file");
  require((size_t)st.st_size == FILE_WORDS * sizeof(uint32_t),
          "stat file size");

  int fd = open(path, O_RDONLY);
  require(fd >= 0, "open verify file");

  uint32_t chunk[1024];
  size_t word_idx = 0;
  while (word_idx < FILE_WORDS) {
    size_t want_bytes = sizeof(chunk);
    size_t got_bytes = 0;
    while (got_bytes < want_bytes) {
      ssize_t n = read(fd, (char *)chunk + got_bytes, want_bytes - got_bytes);
      require(n > 0, "sequential read");
      got_bytes += (size_t)n;
    }
    for (size_t i = 0; i < 1024; i++) {
      require(chunk[i] == pattern_word(file_idx, word_idx + i),
              "sequential pattern match");
    }
    word_idx += 1024;
  }

  static const size_t probes[4] = {0U, 16384U, 32768U, 65535U};
  for (size_t i = 0; i < 4; i++) {
    uint32_t v = 0;
    off_t off = (off_t)(probes[i] * sizeof(uint32_t));
    require(pread(fd, &v, sizeof(v), off) == (ssize_t)sizeof(v),
            "random pread");
    require(v == pattern_word(file_idx, probes[i]), "random pread match");
  }
  require(close(fd) == 0, "close verify file");
}

static void verify_large_file(const char *path) {
  struct stat st;
  require(stat(path, &st) == 0 && st.st_size == LARGE_OFF + 4096,
          "stat large file");
  int fd = open(path, O_RDONLY);
  require(fd >= 0, "open large file");
  uint32_t v = 0;
  require(pread(fd, &v, sizeof(v), LARGE_OFF) == (ssize_t)sizeof(v) &&
              v == LARGE_MAGIC,
          "pread large file magic");
  require(close(fd) == 0, "close large file");
}

static int reap_child(pid_t pid) {
  int status = 0;
  for (;;) {
    pid_t wr = waitpid(pid, &status, 0);
    if (wr < 0 && errno == EINTR) {
      continue;
    }
    require(wr == pid, "waitpid");
    break;
  }
  return (WIFEXITED(status) && WEXITSTATUS(status) == 0) ? 0 : -1;
}

int main(void) {
  char root[128];
  snprintf(root, sizeof(root), "/tmp/ext4-coh-%ld", (long)getpid());
  char dir_sub[160], dir_a[160], dir_b[160];
  snprintf(dir_sub, sizeof(dir_sub), "%s/sub", root);
  snprintf(dir_a, sizeof(dir_a), "%s/sub/a", root);
  snprintf(dir_b, sizeof(dir_b), "%s/sub/b", root);

  require(mkdir(root, 0755) == 0, "mkdir root");
  require(mkdir(dir_sub, 0755) == 0, "mkdir sub");
  require(mkdir(dir_a, 0755) == 0, "mkdir a");
  require(mkdir(dir_b, 0755) == 0, "mkdir b");

  uint32_t *buf = (uint32_t *)malloc(FILE_WORDS * sizeof(uint32_t));
  require(buf != NULL, "malloc pattern");

  char p_data[3][192];
  for (uint32_t f = 0; f < 3; f++) {
    snprintf(p_data[f], sizeof(p_data[f]), "%s/data%u.bin", dir_a, f);
    for (size_t i = 0; i < FILE_WORDS; i++) {
      buf[i] = pattern_word(f, i);
    }
    int fd = open(p_data[f], O_CREAT | O_WRONLY | O_TRUNC, 0644);
    require(fd >= 0, "create data file");
    write_all(fd, buf, FILE_WORDS * sizeof(uint32_t), "write data file");
    require(close(fd) == 0, "close data file");
  }
  free(buf);

  char p_large[192];
  snprintf(p_large, sizeof(p_large), "%s/large.bin", dir_a);
  int lfd = open(p_large, O_CREAT | O_WRONLY | O_TRUNC, 0644);
  require(lfd >= 0, "create large file");
  require(ftruncate(lfd, LARGE_OFF + 4096) == 0, "ftruncate large");
  require(pwrite(lfd, &LARGE_MAGIC, sizeof(LARGE_MAGIC), LARGE_OFF) ==
              (ssize_t)sizeof(LARGE_MAGIC),
          "pwrite large magic");
  require(close(lfd) == 0, "close large file");

  char link_a[192], link_d1[192], top_link[192], child_link[192];
  snprintf(link_a, sizeof(link_a), "%s/link_a", dir_b);
  snprintf(link_d1, sizeof(link_d1), "%s/data1_link", dir_b);
  snprintf(top_link, sizeof(top_link), "%s/top_link", root);
  snprintf(child_link, sizeof(child_link), "%s/child_link", dir_b);

  require(symlink("../a", link_a) == 0, "symlink link_a");
  require(symlink("../a/data1.bin", link_d1) == 0, "symlink data1_link");
  require(symlink("sub/b/link_a", top_link) == 0, "symlink top_link");

  struct stat lst;
  require(lstat(top_link, &lst) == 0 && S_ISLNK(lst.st_mode), "lstat top_link");

  char via_top2[224], via_top_large[224];
  snprintf(via_top2, sizeof(via_top2), "%s/data2.bin", top_link);
  snprintf(via_top_large, sizeof(via_top_large), "%s/large.bin", top_link);

  verify_file_seq_and_rand(link_d1, 1U);
  verify_file_seq_and_rand(via_top2, 2U);
  verify_large_file(via_top_large);

  pid_t c0 = do_fork();
  require(c0 >= 0, "fork c0");
  if (c0 == 0) {
    verify_file_seq_and_rand(link_d1, 1U);
    verify_file_seq_and_rand(via_top2, 2U);
    verify_large_file(via_top_large);
    _exit(0);
  }
  require(reap_child(c0) == 0, "reap c0");

  const uint32_t patched = 0x55AA1234U;
  pid_t c1 = do_fork();
  require(c1 >= 0, "fork c1");
  if (c1 == 0) {
    int fd0 = open(p_data[0], O_WRONLY);
    require(fd0 >= 0, "c1 open data0");
    require(pwrite(fd0, &patched, sizeof(patched), 131072) ==
                (ssize_t)sizeof(patched),
            "c1 pwrite data0");
    require(close(fd0) == 0, "c1 close data0");
    require(symlink("../a/data0.bin", child_link) == 0, "c1 symlink");
    _exit(0);
  }
  require(reap_child(c1) == 0, "reap c1");

  struct stat cst;
  require(lstat(child_link, &cst) == 0 && S_ISLNK(cst.st_mode),
          "parent lstat child_link");
  int fd0 = open(child_link, O_RDONLY);
  require(fd0 >= 0, "parent open child_link");
  uint32_t got = 0;
  require(pread(fd0, &got, sizeof(got), 131072) == (ssize_t)sizeof(got) &&
              got == patched,
          "parent pread sees c1 pwrite via relative symlink");
  require(close(fd0) == 0, "parent close child_link");

  require(unlink(child_link) == 0 && unlink(top_link) == 0 &&
              unlink(link_d1) == 0 && unlink(link_a) == 0,
          "unlink symlinks");
  require(unlink(p_large) == 0 && unlink(p_data[0]) == 0 &&
              unlink(p_data[1]) == 0 && unlink(p_data[2]) == 0,
          "unlink files");
  require(rmdir(dir_b) == 0 && rmdir(dir_a) == 0 && rmdir(dir_sub) == 0 &&
              rmdir(root) == 0,
          "rmdir tree");

  printf("EXT4_LARGE_READ_COHERENCE_ALL_OK\n");
  return 0;
}
