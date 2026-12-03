/* .sbe sample file format (see tools/mitdb_convert.py) */
#ifndef STEADYBEAT_SBE_H
#define STEADYBEAT_SBE_H
#include <stdint.h>

typedef struct {
    char     magic[4];   /* "SBE1" */
    uint32_t fs;
    uint32_t nsamp;
    int32_t  gain;       /* adu per mV */
    int32_t  baseline;
    char     label[16];
} sbe_header_t;

#endif
