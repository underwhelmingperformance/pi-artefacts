#include_next <sys/stat.h>

_Static_assert(sizeof(mode_t) == 0, "Incompatible native ABI fixture");
