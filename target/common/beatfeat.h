/*
 * Beat features for the Steadybeat beat classifier.
 *
 * The same code computes features for training (on the build host) and for live
 * classification on QNX, so the two can never drift apart. Features are relative to
 * the patient's own running template beat wherever possible, because the classifier
 * must work on patients it has never seen.
 */
#ifndef STEADYBEAT_BEATFEAT_H
#define STEADYBEAT_BEATFEAT_H

#include <stdint.h>

#define BF_FS        360
#define BF_PRE       90          /* 250 ms before R */
#define BF_POST      162         /* 450 ms after R */
#define BF_WIN       (BF_PRE + BF_POST)
#define BF_STEP      6
#define BF_NMORPH    (BF_WIN / BF_STEP)   /* 42 */
#define BF_QRS_LO    (60 / BF_STEP)       /* QRS region in the downsampled window */
#define BF_QRS_HI    (130 / BF_STEP)
#define BF_NFEAT     (12 + 2 * BF_NMORPH) /* 96 */

typedef struct {
    float tpl[BF_NMORPH];     /* running template (mV), downsampled */
    float tpl_width;
    int   tpl_n;
    float rr_hist[10];
    int   rr_n;
} beatfeat_t;

void beatfeat_init(beatfeat_t *s);

/*
 * win: BF_WIN raw samples (baseline-free ADU) so that win[BF_PRE] is the R peak.
 * pre_rr / post_rr: RR intervals before and after this beat, in samples (0 if unknown).
 * gain: ADU per mV. out: BF_NFEAT floats. Updates the running template and RR history.
 */
void beatfeat_compute(beatfeat_t *s, const int16_t *win, int pre_rr, int post_rr,
                      int gain, float *out);

#endif
