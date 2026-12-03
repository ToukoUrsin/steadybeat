/*
 * The per-bed beat pipeline shared by qrsd (on QNX) and sbreplay (host reference):
 * QRS detection -> pending beats -> feature extraction -> classification -> beats.
 * All state that matters lives in the sb_checkpoint_t, so a run can be resumed.
 */
#ifndef STEADYBEAT_PIPELINE_H
#define STEADYBEAT_PIPELINE_H

#include "steadybeat.h"

#define PL_RAW_N 8192   /* raw history kept for classification windows (22 s) */
#define PL_PATIENCE (3 * SB_FS)

typedef struct {
    sb_checkpoint_t ck;
    int16_t raw[PL_RAW_N];
    int gain;
    /* classify: returns class 0..4, or -1 if the classifier is unavailable */
    int (*classify)(void *ctx, const float *feat);
    void (*emit)(void *ctx, const sb_beat_t *b);
    void *ctx;
    int classifier_ok;
} pipeline_t;

void pl_init(pipeline_t *p, int64_t first_idx, uint32_t gen);
void pl_feed(pipeline_t *p, const int16_t *s, int n);
void pl_classify_pending(pipeline_t *p, int force);
/* store a raw sample without running the detector (used when resuming) */
static inline void pl_store_raw(pipeline_t *p, int64_t idx, int16_t v) { p->raw[idx & (PL_RAW_N - 1)] = v; }

#endif
