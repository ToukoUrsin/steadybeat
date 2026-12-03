/*
 * sbdetect: run the Steadybeat QRS detector over .sbe files as fast as possible
 * and print every detected beat. Used to measure detector accuracy on the target
 * (QNX 8.0) and, with the same source, on the build host.
 *
 * Output: "<record> <r_index> <searchback>" per beat, then "END <record> <beats>".
 */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "qrs.h"
#include "sbe.h"

static int run(const char *path) {
    FILE *f = fopen(path, "rb");
    if (!f) { fprintf(stderr, "%s: %s\n", path, strerror(errno)); return -1; }
    sbe_header_t h;
    if (fread(&h, sizeof h, 1, f) != 1 || memcmp(h.magic, "SBE1", 4) != 0) {
        fprintf(stderr, "%s: not an SBE1 file\n", path); fclose(f); return -1;
    }
    int16_t *s = malloc(sizeof(int16_t) * h.nsamp);
    if (!s || fread(s, sizeof(int16_t), h.nsamp, f) != h.nsamp) {
        fprintf(stderr, "%s: short read\n", path); fclose(f); free(s); return -1;
    }
    fclose(f);
    char rec[17] = {0};
    memcpy(rec, h.label, 16);
    char *sp = strchr(rec, ' '); if (sp) *sp = 0;

    static qrs_t q;
    qrs_init(&q, 0);
    qrs_beat_t b[4];
    long beats = 0;
    struct timespec t0, t1;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    for (uint32_t i = 0; i < h.nsamp; i++) {
        int k = qrs_feed(&q, s[i], b, 4);
        for (int j = 0; j < k; j++) {
            printf("%s %lld %d\n", rec, (long long)b[j].r_idx, b[j].searchback);
            beats++;
        }
    }
    clock_gettime(CLOCK_MONOTONIC, &t1);
    double us = (t1.tv_sec - t0.tv_sec) * 1e6 + (t1.tv_nsec - t0.tv_nsec) / 1e3;
    printf("END %s %ld %u %.0f\n", rec, beats, h.nsamp, us);
    free(s);
    return 0;
}

int main(int argc, char **argv) {
    if (argc < 2) { fprintf(stderr, "usage: sbdetect file.sbe...\n"); return 2; }
    for (int i = 1; i < argc; i++) run(argv[i]);
    return 0;
}
