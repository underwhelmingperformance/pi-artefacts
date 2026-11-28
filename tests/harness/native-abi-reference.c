#ifdef __linux__
#define _GNU_SOURCE
#endif

#include <errno.h>
#include <limits.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>

#ifdef __APPLE__
#include <libproc.h>
#include <sys/mount.h>
#include <sys/proc.h>
#include <sys/proc_info.h>

_Static_assert(sizeof(mode_t) == 2, "Darwin mode_t size");
_Static_assert(sizeof(struct statfs) == 2168, "Darwin statfs size");
_Static_assert(offsetof(struct statfs, f_fstypename) == 72, "Darwin filesystem name offset");
_Static_assert(offsetof(struct statfs, f_flags) == 64, "Darwin filesystem flags offset");
_Static_assert(MNT_LOCAL == 0x1000, "Darwin local mount flag");
_Static_assert(sizeof(struct proc_bsdinfo) == 136, "Darwin process information size");
_Static_assert(PROC_PIDTBSDINFO == 3, "Darwin process information flavour");
_Static_assert(SSTOP == 4, "Darwin stopped process state");
#else
#include <fcntl.h>
#include <inttypes.h>
#include <sys/sysmacros.h>
#include <unistd.h>

_Static_assert(sizeof(mode_t) == 4, "Linux mode_t size");
_Static_assert(sizeof(struct statx) == 256, "Linux statx size");
_Static_assert(offsetof(struct statx, stx_mask) == 0, "Linux statx mask offset");
_Static_assert(offsetof(struct statx, stx_mode) == 28, "Linux statx mode offset");
_Static_assert(offsetof(struct statx, stx_ino) == 32, "Linux statx inode offset");
_Static_assert(offsetof(struct statx, stx_size) == 40, "Linux statx size offset");
_Static_assert(offsetof(struct statx, stx_btime) == 80, "Linux statx birth time offset");
_Static_assert(offsetof(struct statx, stx_ctime) == 96, "Linux statx change time offset");
_Static_assert(offsetof(struct statx, stx_mtime) == 112, "Linux statx modification time offset");
_Static_assert(offsetof(struct statx, stx_dev_major) == 136, "Linux statx device major offset");
_Static_assert(offsetof(struct statx, stx_dev_minor) == 140, "Linux statx device minor offset");
_Static_assert(offsetof(struct statx, stx_mnt_id) == 144, "Linux statx mount ID offset");
_Static_assert(sizeof(struct statx_timestamp) == 16, "Linux statx timestamp size");
_Static_assert(offsetof(struct statx_timestamp, tv_sec) == 0, "Linux statx timestamp seconds offset");
_Static_assert(offsetof(struct statx_timestamp, tv_nsec) == 8, "Linux statx timestamp nanoseconds offset");
_Static_assert(O_PATH == 010000000, "Linux open path flag");
_Static_assert(AT_EMPTY_PATH == 0x1000, "Linux statx empty path flag");
#define SAVED_POINT_MASK (STATX_TYPE | STATX_MTIME | STATX_CTIME | STATX_INO | STATX_SIZE | STATX_BTIME | STATX_MNT_ID)
_Static_assert(SAVED_POINT_MASK == 0x1bc1, "Linux saved-point statx mask");

static intmax_t nanoseconds(struct statx_timestamp time) {
	return time.tv_sec * INTMAX_C(1000000000) + time.tv_nsec;
}
#endif

int main(int argc, char **argv) {
	if (argc != 3) {
		return 2;
	}

	char *end;
	errno = 0;
	long parsed = strtol(argv[2], &end, 10);
	if (errno != 0 || *end != '\0' || parsed <= 0 || parsed > INT_MAX) {
		return 3;
	}
	pid_t pid = (pid_t)parsed;

#ifdef __APPLE__
	struct statfs filesystem;
	struct proc_bsdinfo process;
	if (statfs(argv[1], &filesystem) != 0 ||
		proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &process, sizeof(process)) != sizeof(process)) {
		perror("native ABI reference");
		return 4;
	}
	printf("{\"pid\":%d,\"stopped\":%s,\"filesystem\":\"%s\",\"local\":%s,"
		"\"abi\":{\"modeBytes\":%zu,\"statfsBytes\":%zu,\"nameOffset\":%zu,\"flagsOffset\":%zu,"
		"\"localFlag\":%u,\"processBytes\":%zu,\"processFlavour\":%u,\"stoppedState\":%u}}\n",
		pid, process.pbi_status == SSTOP ? "true" : "false", filesystem.f_fstypename,
		(filesystem.f_flags & MNT_LOCAL) != 0 ? "true" : "false", sizeof(mode_t), sizeof(filesystem),
		offsetof(struct statfs, f_fstypename), offsetof(struct statfs, f_flags), MNT_LOCAL,
		sizeof(process), PROC_PIDTBSDINFO, SSTOP);
#else
	char path[64];
	if (snprintf(path, sizeof(path), "/proc/%d/status", pid) >= (int)sizeof(path)) {
		return 4;
	}
	FILE *status = fopen(path, "r");
	if (status == NULL) {
		perror("native ABI reference");
		return 5;
	}
	char line[512];
	char state = '\0';
	while (fgets(line, sizeof(line), status) != NULL) {
		if (strncmp(line, "State:", 6) == 0 && sscanf(line, "State: %c", &state) != 1) {
			fclose(status);
			return 6;
		}
	}
	if (ferror(status) || fclose(status) != 0 || state == '\0') {
		return 7;
	}
	struct statx sample;
	int fd = open(argv[1], O_PATH | O_NOFOLLOW);
	if (fd < 0 || statx(fd, "", AT_EMPTY_PATH, SAVED_POINT_MASK, &sample) != 0 || close(fd) != 0) {
		perror("native statx reference");
		return 8;
	}
	if ((sample.stx_mask & SAVED_POINT_MASK) != SAVED_POINT_MASK) {
		fputs("native statx reference requires birth time and mount identity on the fixture mount\n", stderr);
		return 9;
	}
	printf("{\"pid\":%d,\"stopped\":%s,\"abi\":{\"modeBytes\":%zu},"
		"\"statx\":{\"regular\":%s,\"dev\":\"%ju\",\"ino\":\"%ju\",\"size\":\"%ju\",\"birthtimeNs\":\"%jd\","
		"\"mtimeNs\":\"%jd\",\"ctimeNs\":\"%jd\",\"mountId\":\"%ju\"}}\n",
		pid, state == 'T' ? "true" : "false", sizeof(mode_t), S_ISREG(sample.stx_mode) ? "true" : "false",
		(uintmax_t)makedev(sample.stx_dev_major, sample.stx_dev_minor), (uintmax_t)sample.stx_ino,
		(uintmax_t)sample.stx_size, nanoseconds(sample.stx_btime), nanoseconds(sample.stx_mtime),
		nanoseconds(sample.stx_ctime), (uintmax_t)sample.stx_mnt_id);
#endif
	return 0;
}
