/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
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
    char dir_tmpl[] = "/tmp/sym_readlink_XXXXXX";
    char *tmp_dir = mkdtemp(dir_tmpl);
    check_cond(tmp_dir != NULL, "mkdtemp");

    char target_path[256];
    char link1_path[256];
    snprintf(target_path, sizeof(target_path), "%s/target.txt", tmp_dir);
    snprintf(link1_path, sizeof(link1_path), "%s/link1", tmp_dir);

    int tfd = open(target_path, O_CREAT | O_EXCL | O_RDWR, 0644);
    check_cond(tfd >= 0, "create target.txt");
    const char *payload = "TARGET_DATA";
    size_t plen = strlen(payload);
    check_cond(write(tfd, payload, plen) == (ssize_t)plen, "write target.txt");
    close(tfd);

    check_cond(symlink("target.txt", link1_path) == 0, "symlink link1");

    struct stat lst, st;
    check_cond(lstat(link1_path, &lst) == 0, "lstat link1");
    check_cond(S_ISLNK(lst.st_mode), "lstat sees S_ISLNK");
    check_cond(lst.st_size == (off_t)strlen("target.txt"), "lstat st_size == target len");

    check_cond(stat(link1_path, &st) == 0, "stat link1");
    check_cond(S_ISREG(st.st_mode) && st.st_size == (off_t)plen, "stat follows to S_ISREG");

    char buf[128];
    ssize_t rl = readlink(link1_path, buf, sizeof(buf));
    check_cond(rl == (ssize_t)strlen("target.txt") && memcmp(buf, "target.txt", (size_t)rl) == 0,
               "readlink link1");

    int dirfd = open(tmp_dir, O_RDONLY | O_DIRECTORY);
    check_cond(dirfd >= 0, "open dirfd");
    check_cond(symlinkat("target.txt", dirfd, "link2") == 0, "symlinkat link2");

    ssize_t rl2 = readlinkat(dirfd, "link2", buf, sizeof(buf));
    check_cond(rl2 == (ssize_t)strlen("target.txt") && memcmp(buf, "target.txt", (size_t)rl2) == 0,
               "readlinkat link2");

    errno = 0;
    check_cond(readlink(target_path, buf, sizeof(buf)) == -1 && errno == EINVAL,
               "readlink regular file returns EINVAL");
    errno = 0;
    check_cond(readlink("/nonexistent_symlink_path", buf, sizeof(buf)) == -1 && errno == ENOENT,
               "readlink nonexistent returns ENOENT");
    errno = 0;
    check_cond(symlink("target.txt", link1_path) == -1 && errno == EEXIST,
               "symlink existing returns EEXIST");

    check_cond(unlinkat(dirfd, "link2", 0) == 0, "unlinkat link2");
    check_cond(unlink(link1_path) == 0, "unlink link1");
    check_cond(unlink(target_path) == 0, "unlink target.txt");
    close(dirfd);
    check_cond(rmdir(tmp_dir) == 0, "rmdir tmp_dir");

    printf("SYMLINK_READLINK_ALL_OK\n");
    return 0;
}
