/* SPDX-License-Identifier: MIT */
#define _GNU_SOURCE

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

static void check_cond(int cond, const char *msg) {
    if (!cond) {
        fprintf(stderr, "assertion failed: %s (errno=%d)\n", msg, errno);
        exit(1);
    }
}

int main(void) {
    char dir_tmpl[] = "/tmp/umask_chmod_XXXXXX";
    char *tmp_dir = mkdtemp(dir_tmpl);
    check_cond(tmp_dir != NULL, "mkdtemp");

    char file_path[256];
    char sub_path[256];
    snprintf(file_path, sizeof(file_path), "%s/file_masked", tmp_dir);
    snprintf(sub_path, sizeof(sub_path), "%s/sub_masked", tmp_dir);

    mode_t orig_mask = umask(0027);
    check_cond(umask(0027) == 0027, "umask read-back 0027");

    int fd = open(file_path, O_CREAT | O_EXCL | O_RDWR, 0777);
    check_cond(fd >= 0, "open O_CREAT 0777");

    struct stat st;
    check_cond(fstat(fd, &st) == 0, "fstat after create");
    check_cond((st.st_mode & 0777) == 0750, "created mode masked to 0750");

    check_cond(fchmod(fd, 0640) == 0, "fchmod 0640");
    check_cond(fstat(fd, &st) == 0, "fstat after fchmod");
    check_cond((st.st_mode & 0777) == 0640, "fchmod updated mode to 0640");
    close(fd);

    check_cond(stat(file_path, &st) == 0, "stat after close");
    check_cond((st.st_mode & 0777) == 0640, "stat sees 0640");

    check_cond(chmod(file_path, 0600) == 0, "chmod 0600");
    check_cond(stat(file_path, &st) == 0, "stat after chmod");
    check_cond((st.st_mode & 0777) == 0600, "chmod updated mode to 0600");

    umask(0077);
    check_cond(mkdir(sub_path, 0777) == 0, "mkdir 0777 with umask 0077");
    check_cond(stat(sub_path, &st) == 0, "stat sub_masked");
    check_cond(S_ISDIR(st.st_mode) && (st.st_mode & 0777) == 0700,
               "mkdir mode masked to 0700");

    check_cond(chmod(sub_path, 0755) == 0, "chmod sub_masked 0755");
    check_cond(stat(sub_path, &st) == 0, "stat sub_masked after chmod");
    check_cond((st.st_mode & 0777) == 0755, "sub_masked mode updated to 0755");

    errno = 0;
    check_cond(chmod("/nonexistent_umask_chmod_path", 0644) == -1 && errno == ENOENT,
               "chmod nonexistent returns ENOENT");
    errno = 0;
    check_cond(fchmod(-1, 0644) == -1 && errno == EBADF, "fchmod -1 returns EBADF");

    umask(orig_mask);
    check_cond(unlink(file_path) == 0, "unlink file_masked");
    check_cond(rmdir(sub_path) == 0, "rmdir sub_masked");
    check_cond(rmdir(tmp_dir) == 0, "rmdir tmp_dir");

    printf("UMASK_CHMOD_ALL_OK\n");
    return 0;
}
