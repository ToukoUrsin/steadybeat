/*
 * Steadybeat streaming QRS detector.
 *
 * A Pan-Tompkins style detector (band-pass, derivative, squaring, moving-window
 * integration, adaptive thresholds, refractory period, T-wave check and
 * search-back), written for a 360 Hz single-lead stream. It is fed one sample at a
 * time and reports beats with a fixed processing delay.
 *
 * The whole detector state is one plain struct so that it can be checkpointed to
 * another process and restored after a crash (see qrsd.c / alarmd.c).
 */
#ifndef STEADYBEAT_QRS_H
#define STEADYBEAT_QRS_H

#include <stdint.h>

#define QRS_FS            360
#define QRS_MWI_LEN       54     /* 150 ms */
#define QRS_HIST          1024   /* history of filtered / integrated signal (2.8 s) */
#define QRS_RR_N          8

typedef struct {
    double b[3], a[3];
    double x1, x2, y1, y2;
} qrs_biquad_t;

typedef struct {
    /* filters */
    qrs_biquad_t hp1, hp2, lp1, lp2;
    double d_hist[5];
    double mwi_buf[QRS_MWI_LEN];
    double mwi_sum;
    int    mwi_pos;

    /* history ring (indexed by absolute sample number & (QRS_HIST-1)) */
    float  bp[QRS_HIST];   /* band-passed signal */
    float  mwi[QRS_HIST];  /* integrated signal */
    float  slope[QRS_HIST];/* abs derivative */

    int64_t n;             /* number of samples consumed so far (absolute index of next sample) */
    int64_t start;         /* absolute index of first sample fed (after reset) */

    /* peak tracking on the integrated signal */
    double  pk_val;
    int64_t pk_idx;
    int     rising;

    /* adaptive thresholds */
    double spki, npki, thr1, thr2;
    int    learned;
    double learn_max, learn_sum;
    int    learn_cnt;

    /* beat history */
    int64_t last_qrs;       /* absolute index of last accepted R peak (-1 if none) */
    double  last_slope;     /* max slope of last accepted QRS */
    int     rr[QRS_RR_N];   /* recent RR intervals (samples) */
    int     rr_cnt;
    double  rr_avg;

    /* search-back candidate: best peak since last QRS that was below thr1 */
    double  sb_val;
    int64_t sb_idx;
    int64_t sb_mark;        /* last time the search-back timer fired without a beat */
} qrs_t;

typedef struct {
    int64_t r_idx;     /* absolute sample index of the R peak */
    int     rr;        /* RR interval to previous beat in samples (0 if unknown) */
    float   amp;       /* band-passed amplitude at R */
    int     searchback;/* 1 if found by search-back */
} qrs_beat_t;

/* Reset the detector; the next sample fed has absolute index first_idx. */
void qrs_init(qrs_t *q, int64_t first_idx);

/*
 * Feed one sample (raw ADU, baseline removed). Returns the number of beats written
 * to out (0 or 1, rarely 2 when a search-back beat and a new beat coincide).
 */
int  qrs_feed(qrs_t *q, int16_t sample, qrs_beat_t *out, int max_out);

/* Processing delay in samples between a beat's R peak and when it is reported. */
int  qrs_max_delay(void);

#endif
