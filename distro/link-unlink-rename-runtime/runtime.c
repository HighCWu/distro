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
    char dir_tmpl[] = "/tmp/link_rename_XXXXXX";
    char *tmp_dir = mkdtemp(dir_tmpl);
    check_cond(tmp_dir != NULL, "mkdtemp");

    char a_path[256], b_path[256], c_path[256], d_path[256], e_path[256], sub_path[256];
    snprintf(a_path, sizeof(a_path), "%s/a.txt", tmp_dir);
    snprintf(b_path, sizeof(b_path), "%s/b.txt", tmp_dir);
    snprintf(c_path, sizeof(c_path), "%s/c.txt", tmp_dir);
    snprintf(d_path, sizeof(d_path), "%s/d.txt", tmp_dir);
    snprintf(e_path, sizeof(e_path), "%s/e.txt", tmp_dir);
    snprintf(sub_path, sizeof(sub_path), "%s/sub", tmp_dir);

    int dirfd = open(tmp_dir, O_RDONLY | O_DIRECTORY);
    check_cond(dirfd >= 0, "open dirfd");

    int fd = open(a_path, O_CREAT | O_EXCL | O_RDWR, 0644);
    check_cond(fd >= 0, "create a.txt");
    const char *payload = "HARDLINK_DATA";
    size_t plen = strlen(payload);
    check_cond(write(fd, payload, plen) == (ssize_t)plen, "write a.txt");

    struct stat st, st2;
    check_cond(fstat(fd, &st) == 0 && st.st_nlink == 1, "initial st_nlink == 1");
    ino_t orig_ino = st.st_ino;

    check_cond(link(a_path, b_path) == 0, "link a.txt -> b.txt");
    check_cond(stat(a_path, &st) == 0 && st.st_nlink == 2, "st_nlink == 2 after link");
    check_cond(stat(b_path, &st2) == 0 && st2.st_ino == orig_ino && st2.st_nlink == 2,
               "b.txt shares inode");

    check_cond(linkat(dirfd, "a.txt", dirfd, "c.txt", 0) == 0, "linkat a.txt -> c.txt");
    check_cond(stat(a_path, &st) == 0 && st.st_nlink == 3, "st_nlink == 3 after linkat");

    errno = 0;
    check_cond(link(a_path, b_path) == -1 && errno == EEXIST, "link existing returns EEXIST");

    check_cond(unlink(b_path) == 0, "unlink b.txt");
    check_cond(stat(a_path, &st) == 0 && st.st_nlink == 2, "st_nlink == 2 after unlink");

    check_cond(rename(c_path, d_path) == 0, "rename c.txt -> d.txt");
    errno = 0;
    check_cond(stat(c_path, &st) == -1 && errno == ENOENT, "c.txt gone after rename");
    check_cond(stat(d_path, &st) == 0 && st.st_ino == orig_ino && st.st_nlink == 2,
               "d.txt has orig_ino");

    check_cond(renameat(dirfd, "d.txt", dirfd, "e.txt") == 0, "renameat d.txt -> e.txt");
    check_cond(stat(e_path, &st) == 0 && st.st_ino == orig_ino && st.st_nlink == 2,
               "e.txt has orig_ino");

    check_cond(unlink(a_path) == 0, "unlink a.txt");
    check_cond(fstat(fd, &st) == 0 && st.st_nlink == 1, "st_nlink == 1 after unlink a.txt");
    check_cond(unlinkat(dirfd, "e.txt", 0) == 0, "unlinkat e.txt");
    check_cond(fstat(fd, &st) == 0 && st.st_nlink == 0, "st_nlink == 0 while open");

    char rbuf[32];
    check_cond(pread(fd, rbuf, plen, 0) == (ssize_t)plen && memcmp(rbuf, payload, plen) == 0,
               "open unlinked fd still readable");
    close(fd);

    check_cond(mkdirat(dirfd, "sub", 0755) == 0, "mkdirat sub");
    errno = 0;
    check_cond(unlink(sub_path) == -1 && (errno == EISDIR || errno == EPERM),
               "unlink dir returns EISDIR");
    errno = 0;
    check_cond(unlinkat(dirfd, "sub", 0) == -1 && (errno == EISDIR || errno == EPERM),
               "unlinkat dir without AT_REMOVEDIR returns EISDIR");
    check_cond(unlinkat(dirfd, "sub", AT_REMOVEDIR) == 0, "unlinkat AT_REMOVEDIR");

    errno = 0;
    check_cond(unlink("/nonexistent_link_unlink_path") == -1 && errno == ENOENT,
               "unlink nonexistent returns ENOENT");
    errno = 0;
    check_cond(rename("/nonexistent_link_unlink_path", e_path) == -1 && errno == ENOENT,
               "rename nonexistent returns ENOENT");

    close(dirfd);
    check_cond(rmdir(tmp_dir) == 0, "rmdir tmp_dir");

    printf("LINK_UNLINK_RENAME_ALL_OK\n");
    return 0;
}
