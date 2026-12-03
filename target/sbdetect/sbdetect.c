/*
 * sbdetect: run the Steadybeat QRS detector and beat classifier over .sbe files as
 * fast as possible and print every beat. Used to measure accuracy on the target
 * (QNX 8.0) and, from the same source, on the build host.
 *
 *   sbdetect file.sbe...             -> "<rec> <r_index> <searchback> <class>" per beat,
 *                                       then "END <rec> <beats> <samples> <usec>"
 *   sbdetect --features file.ref file.sbe
 *                                    -> "<rec> <index> <symbol> f0 f1 ..." at the reference
 *                                       beats (training data for the classifier)
 */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "beatfeat.h"
#include "beatnet.h"
#include "qrs.h"
#include "sbe.h"

typedef struct {
    sbe_header_t h;
    int16_t *s;
    char rec[17];
} sbe_t;

static int load(const char *path, sbe_t *r) {
    FILE *f = fopen(path, "rb");
    if (!f) { fprintf(stderr, "%s: %s\n", path, strerror(errno)); return -1; }
    if (fread(&r->h, sizeof r->h, 1, f) != 1 || memcmp(r->h.magic, "SBE1", 4) != 0) {
        fprintf(stderr, "%s: not an SBE1 file\n", path); fclose(f); return -1;
    }
    r->s = malloc(sizeof(int16_t) * r->h.nsamp);
    if (!r->s || fread(r->s, sizeof(int16_t), r->h.nsamp, f) != r->h.nsamp) {
        fprintf(stderr, "%s: short read\n", path); fclose(f); free(r->s); return -1;
    }
    fclose(f);
    memset(r->rec, 0, sizeof r->rec);
    memcpy(r->rec, r->h.label, 16);
    char *sp = strchr(r->rec, ' '); if (sp) *sp = 0;
    return 0;
}

/* window around R with edge padding */
static void window(const sbe_t *r, long idx, int16_t *w) {
    for (int i = 0; i < BF_WIN; i++) {
        long j = idx - BF_PRE + i;
        if (j < 0) j = 0;
        if (j >= (long)r->h.nsamp) j = r->h.nsamp - 1;
        w[i] = r->s[j];
    }
}

/* reference labels, used to label detected beats for training (--features) */
static long *g_ref_pos; static char *g_ref_sym; static long g_ref_n;

static char ref_label(long idx) {
    char best = 0; long bd = 55;
    for (long lo = 0, hi = g_ref_n; lo < hi;) {   /* binary search for idx */
        long mid = (lo + hi) / 2;
        if (g_ref_pos[mid] < idx - 54) lo = mid + 1; else hi = mid;
        if (lo >= hi) {
            for (long k = lo; k < g_ref_n && g_ref_pos[k] <= idx + 54; k++) {
                long d = labs(g_ref_pos[k] - idx);
                if (d < bd) { bd = d; best = g_ref_sym[k]; }
            }
        }
    }
    return best;
}

static int run(const char *path) {
    sbe_t r;
    if (load(path, &r) < 0) return -1;
    static qrs_t q;
    qrs_init(&q, 0);
    qrs_beat_t b[4];
    long cap = 8192, n = 0;
    long *pos = malloc(sizeof(long) * cap);
    int *sb = malloc(sizeof(int) * cap);
    struct timespec t0, t1;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    for (uint32_t i = 0; i < r.h.nsamp; i++) {
        int k = qrs_feed(&q, r.s[i], b, 4);
        for (int j = 0; j < k; j++) {
            if (n == cap) { cap *= 2; pos = realloc(pos, sizeof(long) * cap); sb = realloc(sb, sizeof(int) * cap); }
            pos[n] = b[j].r_idx; sb[n] = b[j].searchback; n++;
        }
    }
    /* classification (each beat needs the next beat for its post-RR interval) */
    static beatfeat_t bf;
    beatfeat_init(&bf);
    int16_t w[BF_WIN];
    float feat[BF_NFEAT];
    char *cls = malloc(n + 1);
    for (long k = 0; k < n; k++) {
        window(&r, pos[k], w);
        int pre = k > 0 ? (int)(pos[k] - pos[k - 1]) : 0;
        int post = k + 1 < n ? (int)(pos[k + 1] - pos[k]) : 0;
        beatfeat_compute(&bf, w, pre, post, r.h.gain, feat);
        cls[k] = BN_CLASS_CHAR[beatnet_classify(feat, NULL)];
    }
    clock_gettime(CLOCK_MONOTONIC, &t1);
    if (g_ref_pos) {
        /* training dump: recompute features at the detected beats, label from reference */
        beatfeat_init(&bf);
        for (long k = 0; k < n; k++) {
            window(&r, pos[k], w);
            int pre = k > 0 ? (int)(pos[k] - pos[k - 1]) : 0;
            int post = k + 1 < n ? (int)(pos[k + 1] - pos[k]) : 0;
            beatfeat_compute(&bf, w, pre, post, r.h.gain, feat);
            char lab = ref_label(pos[k]);
            if (!lab) continue;
            printf("%s %ld %c", r.rec, pos[k], lab);
            for (int i = 0; i < BF_NFEAT; i++) printf(" %.5g", feat[i]);
            printf("\n");
        }
        free(pos); free(sb); free(cls); free(r.s);
        return 0;
    }
    for (long k = 0; k < n; k++) printf("%s %ld %d %c\n", r.rec, pos[k], sb[k], cls[k]);
    double us = (t1.tv_sec - t0.tv_sec) * 1e6 + (t1.tv_nsec - t0.tv_nsec) / 1e3;
    printf("END %s %ld %u %.0f\n", r.rec, n, r.h.nsamp, us);
    free(pos); free(sb); free(cls); free(r.s);
    return 0;
}

static int features(const char *ref, const char *path) {
    FILE *f = fopen(ref, "r");
    if (!f) { fprintf(stderr, "%s: %s\n", ref, strerror(errno)); return -1; }
    long cap = 8192;
    g_ref_n = 0;
    g_ref_pos = malloc(sizeof(long) * cap);
    g_ref_sym = malloc(cap);
    char line[256];
    while (fgets(line, sizeof line, f)) {
        long s; char c;
        if (sscanf(line, "%ld %c", &s, &c) != 2) continue;
        if (!strchr("NLRBAaJSVrFejnE/fQ", c)) continue;
        if (g_ref_n == cap) { cap *= 2; g_ref_pos = realloc(g_ref_pos, sizeof(long) * cap); g_ref_sym = realloc(g_ref_sym, cap); }
        g_ref_pos[g_ref_n] = s; g_ref_sym[g_ref_n] = c; g_ref_n++;
    }
    fclose(f);
    return run(path);
}

int main(int argc, char **argv) {
    if (argc >= 4 && strcmp(argv[1], "--features") == 0) return features(argv[2], argv[3]);
    if (argc < 2) { fprintf(stderr, "usage: sbdetect file.sbe... | --features file.ref file.sbe\n"); return 2; }
    for (int i = 1; i < argc; i++) run(argv[i]);
    return 0;
}
