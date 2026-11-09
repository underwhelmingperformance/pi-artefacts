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
_Static_assert(sizeof(mode_t) == 4, "Linux mode_t size");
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
	printf("{\"pid\":%d,\"stopped\":%s,\"abi\":{\"modeBytes\":%zu}}\n",
		pid, state == 'T' ? "true" : "false", sizeof(mode_t));
#endif
	return 0;
}
