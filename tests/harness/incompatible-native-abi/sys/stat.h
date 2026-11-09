#include_next <sys/stat.h>

#if !defined(__APPLE__) || defined(__x86_64__)
_Static_assert(sizeof(mode_t) == 0, "Incompatible native ABI fixture");
#endif
