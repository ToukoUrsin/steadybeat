#include "beatfeat.h"

#include <math.h>
#include <string.h>

void beatfeat_init(beatfeat_t *s) { memset(s, 0, sizeof(*s)); }

static float median3(float a, float b, float c) {
    if (a > b) { float t = a; a = b; b = t; }
    if (b > c) { float t = b; b = c; c = t; }
    if (a > b) { float t = a; a = b; b = t; }
    return b;
}

static float corr(const float *a, const float *b, int n) {
    float ma = 0, mb = 0;
    for (int i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    float sab = 0, saa = 0, sbb = 0;
    for (int i = 0; i < n; i++) {
        float x = a[i] - ma, y = b[i] - mb;
        sab += x * y; saa += x * x; sbb += y * y;
    }
    return (saa > 0 && sbb > 0) ? sab / sqrtf(saa * sbb) : 0.0f;
}

void beatfeat_compute(beatfeat_t *s, const int16_t *win, int pre_rr, int post_rr,
                      int gain, float *out) {
    const float g = gain > 0 ? (float)gain : 200.0f;
    float base = median3(win[0], win[BF_PRE / 2], win[BF_PRE - 30]);

    /* RR features */
    float pre = pre_rr > 0 ? pre_rr / (float)BF_FS : 0.8f;
    float post = post_rr > 0 ? post_rr / (float)BF_FS : pre;
    float local = 0;
    int k = s->rr_n < 10 ? s->rr_n : 10;
    for (int i = 0; i < k; i++) local += s->rr_hist[i];
    local = k ? local / k : pre;

    /* QRS width at half amplitude, in units of 100 ms */
    float ramp = fabsf(win[BF_PRE] - base);
    int w = 1;
    for (int i = BF_PRE - 1; i > BF_PRE - 60 && fabsf(win[i] - base) > 0.5f * ramp; i--) w++;
    for (int i = BF_PRE + 1; i < BF_PRE + 60 && fabsf(win[i] - base) > 0.5f * ramp; i++) w++;
    float width = w / (float)BF_FS * 10.0f;

    /* downsampled morphology, mV */
    float m[BF_NMORPH];
    for (int i = 0; i < BF_NMORPH; i++) {
        float acc = 0;
        for (int j = 0; j < BF_STEP; j++) acc += win[i * BF_STEP + j];
        m[i] = (acc / BF_STEP - base) / g;
    }

    if (s->tpl_n == 0) {
        memcpy(s->tpl, m, sizeof m);
        s->tpl_width = width;
    }
    float amp = 0;
    for (int i = 0; i < BF_NMORPH; i++) if (fabsf(s->tpl[i]) > amp) amp = fabsf(s->tpl[i]);
    if (amp < 0.1f) amp = 0.1f;

    float c_qrs = corr(m + BF_QRS_LO, s->tpl + BF_QRS_LO, BF_QRS_HI - BF_QRS_LO);
    float c_all = corr(m, s->tpl, BF_NMORPH);
    float e_b = 0, e_t = 0, dmax = 0, darea = 0;
    for (int i = BF_QRS_LO; i < BF_QRS_HI; i++) { e_b += m[i] * m[i]; e_t += s->tpl[i] * s->tpl[i]; }
    for (int i = 0; i < BF_NMORPH; i++) {
        float d = (m[i] - s->tpl[i]) / amp;
        if (fabsf(d) > dmax) dmax = fabsf(d);
        darea += fabsf(d);
    }
    float eratio = e_t > 0 ? sqrtf(e_b / e_t) : 1.0f;
    if (eratio > 5.0f) eratio = 5.0f;

    int f = 0;
    out[f++] = local > 0 ? pre / local : 1.0f;
    out[f++] = local > 0 ? post / local : 1.0f;
    out[f++] = pre > 0 ? post / pre : 1.0f;
    out[f++] = pre;
    out[f++] = local;
    out[f++] = width;
    out[f++] = s->tpl_width > 0 ? width / s->tpl_width : 1.0f;
    out[f++] = c_qrs;
    out[f++] = c_all;
    out[f++] = eratio;
    out[f++] = dmax;
    out[f++] = darea / BF_NMORPH;
    for (int i = 0; i < BF_NMORPH; i++) out[f++] = m[i] / amp;                 /* shape */
    for (int i = 0; i < BF_NMORPH; i++) out[f++] = (m[i] - s->tpl[i]) / amp;   /* vs template */

    /* update template with beats that look like the dominant rhythm */
    /* (premature beats are never used: in bigeminy half of all beats are ectopic) */
    int premature = pre_rr > 0 && local > 0 && pre < 0.9f * local;
    if (!premature && (s->tpl_n < 8 || c_qrs > 0.9f)) {
        float a = s->tpl_n < 8 ? 1.0f / (s->tpl_n + 1) : 0.05f;
        for (int i = 0; i < BF_NMORPH; i++) s->tpl[i] += a * (m[i] - s->tpl[i]);
        s->tpl_width += a * (width - s->tpl_width);
        s->tpl_n++;
    }
    if (pre_rr > 0) {
        s->rr_hist[s->rr_n % 10] = pre;
        s->rr_n++;
    }
}
