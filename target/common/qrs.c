/* Steadybeat streaming QRS detector. See qrs.h. */
#include "qrs.h"

#include <math.h>
#include <string.h>

#define PI 3.14159265358979323846

#define REFRACT     72      /* 200 ms */
#define TWAVE_WIN   130     /* 360 ms */
#define LEARN_LEN   (2 * QRS_FS)
#define SEARCH_WIN  27      /* +-75 ms to locate the R peak in the band-passed signal */
#define BP_DELAY    0       /* biquads are causal; we search the band-passed history directly */
#define MWI_DELAY   (QRS_MWI_LEN / 2 + 2)
#ifndef LOC_FRAC
#define LOC_FRAC    0.8
#endif

static void biquad_lp(qrs_biquad_t *f, double fc) {
    double w0 = 2.0 * PI * fc / QRS_FS, c = cos(w0), s = sin(w0);
    double alpha = s / (2.0 * 0.7071067811865476);
    double a0 = 1.0 + alpha;
    f->b[0] = (1.0 - c) / 2.0 / a0; f->b[1] = (1.0 - c) / a0; f->b[2] = f->b[0];
    f->a[0] = 1.0; f->a[1] = -2.0 * c / a0; f->a[2] = (1.0 - alpha) / a0;
    f->x1 = f->x2 = f->y1 = f->y2 = 0;
}

static void biquad_hp(qrs_biquad_t *f, double fc) {
    double w0 = 2.0 * PI * fc / QRS_FS, c = cos(w0), s = sin(w0);
    double alpha = s / (2.0 * 0.7071067811865476);
    double a0 = 1.0 + alpha;
    f->b[0] = (1.0 + c) / 2.0 / a0; f->b[1] = -(1.0 + c) / a0; f->b[2] = f->b[0];
    f->a[0] = 1.0; f->a[1] = -2.0 * c / a0; f->a[2] = (1.0 - alpha) / a0;
    f->x1 = f->x2 = f->y1 = f->y2 = 0;
}

static inline double biquad(qrs_biquad_t *f, double x) {
    double y = f->b[0] * x + f->b[1] * f->x1 + f->b[2] * f->x2 - f->a[1] * f->y1 - f->a[2] * f->y2;
    f->x2 = f->x1; f->x1 = x; f->y2 = f->y1; f->y1 = y;
    return y;
}

int qrs_max_delay(void) { return TWAVE_WIN + QRS_MWI_LEN + 40; }

void qrs_init(qrs_t *q, int64_t first_idx) {
    memset(q, 0, sizeof(*q));
    biquad_hp(&q->hp1, 5.0);  biquad_hp(&q->hp2, 5.0);
    biquad_lp(&q->lp1, 15.0); biquad_lp(&q->lp2, 15.0);
    q->n = first_idx;
    q->start = first_idx;
    q->last_qrs = -1;
    q->sb_idx = -1;
}

static void update_rr(qrs_t *q, int rr) {
    if (rr <= 0) return;
    /* ignore implausible intervals (> 3 s or < 200 ms) for the average */
    if (rr > 3 * QRS_FS || rr < REFRACT) return;
    q->rr[q->rr_cnt % QRS_RR_N] = rr;
    q->rr_cnt++;
    int k = q->rr_cnt < QRS_RR_N ? q->rr_cnt : QRS_RR_N;
    double s = 0;
    for (int i = 0; i < k; i++) s += q->rr[i];
    q->rr_avg = s / k;
}

static void set_thr(qrs_t *q) {
    q->thr1 = q->npki + 0.25 * (q->spki - q->npki);
    q->thr2 = 0.5 * q->thr1;
}

/* Locate the R peak around an integrated-signal peak and return its max slope. */
static int64_t locate_r(qrs_t *q, int64_t mwi_idx, double *slope_out, float *amp_out) {
    int64_t lo = mwi_idx - QRS_MWI_LEN - 8, hi = mwi_idx - 4;
    if (lo < q->start) lo = q->start;
    if (lo < q->n - QRS_HIST + 1) lo = q->n - QRS_HIST + 1;
    int64_t best = mwi_idx;
    double bestv = -1, maxslope = 0;
    for (int64_t i = lo; i <= hi && i < q->n; i++) {
        double v = fabs(q->bp[i & (QRS_HIST - 1)]);
        if (v > bestv) { bestv = v; best = i; }
        double s = q->slope[i & (QRS_HIST - 1)];
        if (s > maxslope) maxslope = s;
    }
    /* wide complexes: prefer the earliest deflection that is nearly as large */
    for (int64_t i = lo; i < best; i++) {
        if (fabs(q->bp[i & (QRS_HIST - 1)]) >= LOC_FRAC * bestv) { best = i; break; }
    }
    *slope_out = maxslope;
    *amp_out = q->bp[best & (QRS_HIST - 1)];
    return best;
}

static int accept(qrs_t *q, int64_t r, double pk, double slope, float amp, int sb,
                  qrs_beat_t *out) {
    int rr = q->last_qrs >= 0 ? (int)(r - q->last_qrs) : 0;
    if (sb) q->spki = 0.25 * pk + 0.75 * q->spki;
    else    q->spki = 0.125 * pk + 0.875 * q->spki;
    set_thr(q);
    update_rr(q, rr);
    q->last_qrs = r;
    q->last_slope = slope;
    q->sb_val = 0;
    q->sb_idx = -1;
    out->r_idx = r;
    out->rr = rr;
    out->amp = amp;
    out->searchback = sb;
    return 1;
}

static void noise_peak(qrs_t *q, double pk) {
    q->npki = 0.125 * pk + 0.875 * q->npki;
    set_thr(q);
}

/* Evaluate a completed peak of the integrated signal. */
static int handle_peak(qrs_t *q, double pk, int64_t pidx, qrs_beat_t *out) {
    double slope; float amp;
    int64_t r = locate_r(q, pidx, &slope, &amp);
    if (q->last_qrs >= 0 && r - q->last_qrs < REFRACT) {
        /* within refractory period: keep the larger of the two as the QRS */
        return 0;
    }
    if (pk > q->thr1) {
        if (q->last_qrs >= 0 && r - q->last_qrs < TWAVE_WIN && slope < 0.5 * q->last_slope &&
            pk < q->spki) {
            noise_peak(q, pk);  /* T wave */
            return 0;
        }
        return accept(q, r, pk, slope, amp, 0, out);
    }
    /* below threshold: noise, but remember as a search-back candidate */
    noise_peak(q, pk);
    if (pk > q->thr2 * 0.5 && pk > q->sb_val &&
        (q->last_qrs < 0 || r - q->last_qrs >= REFRACT)) {
        q->sb_val = pk;
        q->sb_idx = pidx;
    }
    return 0;
}

/* Peak tracking on the integrated signal: a peak completes when the signal has
   fallen to half of its maximum since it started rising. */
static int track_peak(qrs_t *q, double m, int64_t i, qrs_beat_t *out, int max_out) {
    int nout = 0;
    if (m > q->pk_val) {
        q->pk_val = m;
        q->pk_idx = i;
        q->rising = 1;
    } else if (q->rising && m < 0.5 * q->pk_val) {
        if (nout < max_out) nout += handle_peak(q, q->pk_val, q->pk_idx, &out[nout]);
        q->rising = 0;
        q->pk_val = m;
    } else if (!q->rising) {
        q->pk_val = m;  /* track the valley */
    }
    return nout;
}

int qrs_feed(qrs_t *q, int16_t sample, qrs_beat_t *out, int max_out) {
    int nout = 0;
    double x = sample;
    double y = biquad(&q->lp2, biquad(&q->lp1, biquad(&q->hp2, biquad(&q->hp1, x))));

    /* five-point derivative */
    memmove(&q->d_hist[1], &q->d_hist[0], 4 * sizeof(double));
    q->d_hist[0] = y;
    double d = (2 * q->d_hist[0] + q->d_hist[1] - q->d_hist[3] - 2 * q->d_hist[4]) / 8.0;
    double sq = d * d;

    q->mwi_sum += sq - q->mwi_buf[q->mwi_pos];
    q->mwi_buf[q->mwi_pos] = sq;
    q->mwi_pos = (q->mwi_pos + 1) % QRS_MWI_LEN;
    double m = q->mwi_sum / QRS_MWI_LEN;
    if (m < 0) m = 0;

    int64_t i = q->n;
    q->bp[i & (QRS_HIST - 1)] = (float)y;
    q->mwi[i & (QRS_HIST - 1)] = (float)m;
    q->slope[i & (QRS_HIST - 1)] = (float)fabs(d);
    q->n++;

    /* learning phase: first 2 s after (re)start */
    if (!q->learned) {
        if (i - q->start > 40) {   /* skip filter start-up transient */
            if (m > q->learn_max) q->learn_max = m;
            q->learn_sum += m;
            q->learn_cnt++;
        }
        if (i - q->start >= LEARN_LEN) {
            q->spki = 0.25 * q->learn_max;
            q->npki = 0.5 * (q->learn_sum / (q->learn_cnt ? q->learn_cnt : 1));
            set_thr(q);
            q->learned = 1;
            q->pk_val = 0;
            q->rising = 0;
            /* replay the learning window so its beats are not lost */
            for (int64_t j = q->start + 40; j <= i && nout < max_out; j++)
                nout += track_peak(q, q->mwi[j & (QRS_HIST - 1)], j, &out[nout], max_out - nout);
        }
        return nout;
    }

    if (nout < max_out) nout += track_peak(q, m, i, &out[nout], max_out - nout);

    /* search-back when no beat for 1.66 average RR */
    if (q->last_qrs >= 0 && q->rr_avg > 0 && nout < max_out) {
        int64_t ref = q->last_qrs > q->sb_mark ? q->last_qrs : q->sb_mark;
        if ((double)(i - ref) > 1.66 * q->rr_avg) {
            int done = 0;
            if (q->sb_idx >= 0 && q->sb_val > q->thr2) {
                double slope; float amp;
                int64_t r = locate_r(q, q->sb_idx, &slope, &amp);
                if (r - q->last_qrs >= REFRACT) {
                    nout += accept(q, r, q->sb_val, slope, amp, 1, &out[nout]);
                    done = 1;
                }
            }
            if (!done) {
                /* nothing above the search-back threshold: the QRS amplitude has
                   probably dropped, so let the signal level decay toward the noise */
                q->spki = 0.5 * (q->spki + q->npki);
                set_thr(q);
                q->sb_mark = i;
            }
            q->sb_idx = -1;
            q->sb_val = 0;
        }
    }
    return nout;
}
