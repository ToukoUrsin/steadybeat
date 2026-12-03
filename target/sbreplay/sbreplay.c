/*
 * sbreplay: host reference for the live pipeline.
 *
 *   sbreplay file.sbe <first_idx> <rec_start> <end_idx> [lost.txt]
 *
 * Plays a record the way ecgd does (sample i = record[(i - rec_start) mod len]),
 * starts the same pipeline as qrsd at sample first_idx, without any interruption,
 * Sample ranges listed in lost.txt ("from to" per line, end exclusive) are zeroed,
 * exactly as ecgd zeroes samples that overflowed the front-end FIFO.
 * It prints every beat as "<id> <r> <class> <searchback>". The fault-injection
 * campaign compares the beats qrsd produced on QNX, while being crashed, with this.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "beatnet.h"
#include "pipeline.h"
#include "sbe.h"

static int classify(void *ctx, const float *feat) { (void)ctx; return beatnet_classify(feat, NULL); }
static void emit(void *ctx, const sb_beat_t *b) {
    (void)ctx;
    printf("%lld %lld %c %d\n", (long long)b->id, (long long)b->r, b->cls, b->searchback);
}

int main(int argc, char **argv) {
    if (argc != 5 && argc != 6) { fprintf(stderr, "usage: sbreplay file.sbe first_idx rec_start end_idx [lost.txt]\n"); return 2; }
    static long long lf[4096], lt[4096];
    int nl = 0;
    if (argc == 6) {
        FILE *L = fopen(argv[5], "r");
        if (!L) { perror(argv[5]); return 1; }
        while (nl < 4096 && fscanf(L, "%lld %lld", &lf[nl], &lt[nl]) == 2) nl++;
        fclose(L);
    }
    FILE *f = fopen(argv[1], "rb");
    if (!f) { perror(argv[1]); return 1; }
    sbe_header_t h;
    if (fread(&h, sizeof h, 1, f) != 1) return 1;
    int16_t *s = malloc(2 * h.nsamp);
    if (fread(s, 2, h.nsamp, f) != h.nsamp) return 1;
    fclose(f);
    long long first = atoll(argv[2]), rs = atoll(argv[3]), end = atoll(argv[4]);
    static pipeline_t pl;
    pl.classify = classify;
    pl.emit = emit;
    pl.gain = h.gain;
    pl_init(&pl, first, 0);
    for (long long i = first; i < end; i++) {
        long long k = (i - rs) % h.nsamp;
        if (k < 0) k += h.nsamp;
        int16_t v = s[k];
        for (int j = 0; j < nl; j++) if (i >= lf[j] && i < lt[j]) { v = 0; break; }
        pl_feed(&pl, &v, 1);
    }
    return 0;
}
