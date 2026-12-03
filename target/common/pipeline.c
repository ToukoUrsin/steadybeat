#include <string.h>

#include "beatnet.h"
#include "pipeline.h"

void pl_init(pipeline_t *p, int64_t first_idx, uint32_t gen) {
    memset(&p->ck, 0, sizeof p->ck);
    p->ck.gen = gen;
    p->ck.last_r = -1;
    qrs_init(&p->ck.q, first_idx);
    beatfeat_init(&p->ck.bf);
    p->classifier_ok = 1;
}

static void emit(pipeline_t *p, int64_t r, int sb, char cls) {
    sb_checkpoint_t *ck = &p->ck;
    sb_beat_t b = {.id = ck->next_beat_id++, .r = r,
                   .rr = ck->last_r >= 0 ? (int32_t)(r - ck->last_r) : 0,
                   .cls = cls, .searchback = (uint8_t)sb};
    ck->last_r = r;
    memmove(&ck->pending_r[0], &ck->pending_r[1], sizeof(int64_t) * (SB_PENDING_MAX - 1));
    memmove(&ck->pending_sb[0], &ck->pending_sb[1], sizeof(int32_t) * (SB_PENDING_MAX - 1));
    ck->npending--;
    p->emit(p->ctx, &b);
}

/*
 * Classify pending beats in order. A beat needs the next beat (for its post-RR) and
 * BF_POST samples after its R peak. force: classify the oldest beat now even if that
 * is not yet possible, or emit it as '?' if the classifier is unavailable.
 */
void pl_classify_pending(pipeline_t *p, int force) {
    sb_checkpoint_t *ck = &p->ck;
    while (ck->npending > 0) {
        int64_t r = ck->pending_r[0];
        int have_next = ck->npending > 1;
        if ((!have_next || ck->q.n < r + BF_POST) && !force) return;
        int16_t w[BF_WIN];
        for (int i = 0; i < BF_WIN; i++) {
            int64_t j = r - BF_PRE + i;
            if (j >= ck->q.n) j = ck->q.n - 1;
            w[i] = p->raw[j & (PL_RAW_N - 1)];
        }
        int pre = ck->last_r >= 0 ? (int)(r - ck->last_r) : 0;
        int post = have_next ? (int)(ck->pending_r[1] - r) : 0;
        beatfeat_t bf = ck->bf;          /* commit the feature state only once classified */
        float feat[BF_NFEAT];
        beatfeat_compute(&bf, w, pre, post, p->gain, feat);
        int c = p->classify(p->ctx, feat);
        char cls;
        if (c >= 0 && c < BN_NCLASS) {
            cls = BN_CLASS_CHAR[c];
            p->classifier_ok = 1;
        } else {
            p->classifier_ok = 0;
            if (!force && ck->q.n - r < PL_PATIENCE) return;   /* retry later */
            cls = '?';
        }
        ck->bf = bf;
        emit(p, r, ck->pending_sb[0], cls);
        force = 0;
    }
}

void pl_feed(pipeline_t *p, const int16_t *s, int n) {
    sb_checkpoint_t *ck = &p->ck;
    qrs_beat_t b[4];
    for (int i = 0; i < n; i++) {
        p->raw[ck->q.n & (PL_RAW_N - 1)] = s[i];
        int k = qrs_feed(&ck->q, s[i], b, 4);
        for (int j = 0; j < k; j++) {
            if (ck->npending == SB_PENDING_MAX) pl_classify_pending(p, 1);
            ck->pending_r[ck->npending] = b[j].r_idx;
            ck->pending_sb[ck->npending] = b[j].searchback;
            ck->npending++;
        }
        if (k) pl_classify_pending(p, 0);
    }
}
