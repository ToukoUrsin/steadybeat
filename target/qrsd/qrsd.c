/*
 * qrsd: per-bed beat detector.
 *
 *   qrsd -b <bed 1..4>
 *
 * Reads /dev/ecg/<bed> every 100 ms, runs the streaming QRS detector, classifies
 * each beat with beatnet (message passing) once the next beat is known, and sends
 * the beats to alarmd together with a checkpoint of its complete state.
 *
 * On start it asks alarmd for the last checkpoint of its bed. If there is one and
 * the samples after it are still in ecgd's ring, it resumes exactly where the
 * previous instance stopped: the beats it produces are identical to an
 * uninterrupted run, so a crash loses no beats and duplicates none.
 *
 * SIGUSR1 makes it hang (fault injection): it stops reading and reporting, and the
 * alarmd watchdog has to notice.
 *
 * PLANTED DEFECT (recall replay, "reboot cycle"): the checkpoint carries a 32-bit
 * millisecond monitoring clock, and qrsd asserts that it never goes backwards. After
 * 2^32 ms (49.7 days) it wraps, the assert aborts, and every restart resumes from the
 * checkpoint taken just before the wrap and aborts again. Process isolation keeps this
 * to one bed; only alarmd's crash-loop breaker (3 resumes from the same point) ends it.
 * The clock is advanced to near the wrap on request (alarmd's update reply).
 */
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/neutrino.h>

#include "pipeline.h"
#include "sbtrace.h"

#define TICK_NS  200000000   /* 5 reads a second: each wakeup costs a context switch */
#define FLAT_MIN SB_FS                /* 1 s without signal = lead off */

static int g_bed;
static volatile sig_atomic_t g_hang;
static pipeline_t pl;
static sb_update_t out;              /* outbox: beats not yet delivered to alarmd */
static int g_alarm = -1, g_beatnet = -1;
static uint64_t g_t0;
static int64_t g_flat_since = -1;
static int16_t g_flat_lo, g_flat_hi;
static uint32_t g_starts, g_resumed;
static int g_noresume;               /* -n: never resume (the counterfactual for the fault campaign) */
static int64_t g_next_id;             /* with -n: keep numbering beats where the last detector stopped */

static void on_usr1(int sig) { (void)sig; g_hang = 1; }

static int classify(void *ctx, const float *feat) {
    (void)ctx;
    sb_classify_t m;
    m.h.type = SB_MSG_CLASSIFY;
    m.h.bed = g_bed;
    memcpy(m.feat, feat, sizeof m.feat);
    sb_classify_reply_t rep;
    if (sb_send(SB_NAME_BEATNET, &g_beatnet, &m, sizeof m, &rep, sizeof rep) < 0) return -1;
    return rep.cls;
}

static void emit(void *ctx, const sb_beat_t *b) {
    (void)ctx;
    if (out.nbeats == SB_UPDATE_BEATS) {
        /* alarmd has been unreachable for a long time: keep the newest beats */
        memmove(&out.beats[0], &out.beats[1], sizeof(sb_beat_t) * (SB_UPDATE_BEATS - 1));
        out.nbeats--;
    }
    out.beats[out.nbeats++] = *b;
    sb_rt(SB_RT_BEAT, g_bed, b->id, b->r);
}

static void track_flat(const int16_t *s, int n, int64_t idx) {
    /* lead-off: signal stuck within a few ADU for a second */
    for (int i = 0; i < n; i++, idx++) {
        if (g_flat_since >= 0 && s[i] >= g_flat_lo - 2 && s[i] <= g_flat_hi + 2) {
            if (s[i] < g_flat_lo) g_flat_lo = s[i];
            if (s[i] > g_flat_hi) g_flat_hi = s[i];
            if (g_flat_hi - g_flat_lo <= 4) continue;
        }
        g_flat_since = idx;
        g_flat_lo = g_flat_hi = s[i];
    }
}

static void send_update(void) {
    sb_update_reply_t rep = {0};
    out.h.type = SB_MSG_UPDATE;
    out.h.bed = g_bed;
    out.pid = getpid();
    out.classifier_ok = pl.classifier_ok;
    out.t0_ns = g_t0;
    out.n = pl.ck.q.n;
    out.last_qrs = pl.ck.q.last_qrs;
    out.flat_since = (g_flat_since >= 0 && pl.ck.q.n - g_flat_since >= FLAT_MIN) ? g_flat_since : -1;
    out.qrsd_starts = g_starts;
    out.resumed = g_resumed;
    pl.ck.valid = 1;
    out.ck = pl.ck;
    if (sb_send(SB_NAME_ALARM, &g_alarm, &out, sizeof out, &rep, sizeof rep) >= 0) out.nbeats = 0;
    if (rep.warp_ms) {
        pl.ck.mon_ms = 0xffffffffu - rep.warp_ms;
        printf("qrsd bed %d: monitoring clock set to %u ms, %u ms before it wraps (49.7 days)\n", g_bed,
               pl.ck.mon_ms, rep.warp_ms);
        fflush(stdout);
    }
}

static int open_ecg(const char *path) {
    int fd = -1;
    for (int i = 0; i < 200 && (fd = open(path, O_RDONLY)) < 0; i++) usleep(50000);
    return fd;
}

static int resume(int fd, const sb_ecg_info_t *info) {
    sb_resume_t m = {.h = {.type = SB_MSG_RESUME, .bed = g_bed}};
    static sb_resume_reply_t rep;
    int ok = 0;
    for (int tries = 0; tries < 300; tries++) {   /* alarmd may be restarting too: wait up to 30 s */
        if (sb_send(SB_NAME_ALARM, &g_alarm, &m, sizeof m, &rep, sizeof rep) >= 0) { ok = 1; break; }
        usleep(100000);
    }
    if (!ok) return 0;
    g_starts = rep.qrsd_starts;
    g_resumed = rep.resumed;
    if (rep.refused) {   /* the breaker withheld a checkpoint we kept crashing from: start fresh, keep numbering */
        g_next_id = rep.ck.next_beat_id;
        printf("qrsd bed %d: alarmd's crash-loop breaker refused the checkpoint, starting fresh\n", g_bed);
        return 0;
    }
    /* whatever happens next, keep numbering beats where the last detector stopped:
       a fresh start that counted from 0 again would look like old beats to alarmd */
    if (rep.ok && rep.ck.valid) g_next_id = rep.ck.next_beat_id;
    if (!rep.ok || !rep.ck.valid || rep.ck.gen != info->gen) return 0;
    if (g_noresume) return 0;
    /* we need the raw samples of the pending beats (classification windows) again */
    int64_t from = rep.ck.npending ? rep.ck.pending_r[0] : rep.ck.q.n;
    from -= BF_PRE + 8;
    if (from < 0) from = 0;
    if (from < info->oldest || rep.ck.q.n > info->head || rep.ck.q.n - from > PL_RAW_N) return 0;
    if (devctl(fd, SB_DCMD_SEEK, &from, sizeof from, NULL) != EOK) return 0;
    int64_t idx = from;
    while (idx < rep.ck.q.n) {
        int16_t buf[1024];
        int64_t want = rep.ck.q.n - idx;
        if (want > 1024) want = 1024;
        ssize_t got = read(fd, buf, want * 2);
        if (got <= 0) return 0;
        for (int i = 0; i < got / 2; i++, idx++) pl_store_raw(&pl, idx, buf[i]);
    }
    pl.ck = rep.ck;
    g_resumed++;
    return 1;
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 1024);  /* one write per line: the console is shared with SLM */
    int opt, prio = 25;
    while ((opt = getopt(argc, argv, "b:p:n")) != -1) {
        if (opt == 'n') g_noresume = 1;
        if (opt == 'b') g_bed = atoi(optarg);
        else if (opt == 'p') prio = atoi(optarg);
    }
    if (g_bed < 1 || g_bed > SB_NBEDS) {
        fprintf(stderr, "usage: qrsd -b <1..%d> [-p prio]\n", SB_NBEDS);
        return 1;
    }
    sb_sched(SCHED_FIFO, &prio);
    sb_rt_proc(SB_RT_C_QRSD, g_bed);
    signal(SIGUSR1, on_usr1);

    char path[32];
    snprintf(path, sizeof path, "/dev/ecg/%d", g_bed);
    int fd = open_ecg(path);
    if (fd < 0) { perror(path); return 1; }
    sb_ecg_info_t info;
    if (devctl(fd, SB_DCMD_INFO, &info, sizeof info, NULL) != EOK) { perror("SB_DCMD_INFO"); return 1; }
    g_t0 = info.t0_ns;

    pl.classify = classify;
    pl.emit = emit;
    pl.gain = info.gain;
    pl.classifier_ok = 1;
    int resumed = resume(fd, &info);
    if (!resumed) {
        pl_init(&pl, info.head, info.gen);
        pl.ck.next_beat_id = g_next_id;
        int64_t at = info.head;
        devctl(fd, SB_DCMD_SEEK, &at, sizeof at, NULL);
    }
    g_starts++;
    printf("qrsd bed %d: %s at sample %lld\n", g_bed,
           resumed ? "resumed from checkpoint" : "fresh start", (long long)pl.ck.q.n);
    fflush(stdout);

    struct timespec next;
    clock_gettime(CLOCK_MONOTONIC, &next);
    uint64_t last_update = 0;
#ifdef SB_RT_TRACE
    int64_t cycle = 0;
    struct timespec due = next;
#endif
    for (;;) {
        if (g_hang) for (;;) pause();   /* injected hang: alive but silent */
#ifdef SB_RT_TRACE
        sb_rt(SB_RT_QRS_WAKE, g_bed, (int64_t)due.tv_sec * 1000000000ll + due.tv_nsec, cycle++);
#endif

        /* a record change on this bed starts a new generation: start over */
        /* (checked once a second, and at once when a read fails) */
        static sb_ecg_info_t ni;
        static int since_info = 1 << 20;
        if (fd >= 0 && ++since_info >= 5) {
            since_info = 0;
            if (devctl(fd, SB_DCMD_INFO, &ni, sizeof ni, NULL) != EOK) {
                /* ecgd went away (crash): reconnect to the restarted driver */
                close(fd);
                fd = -1;
            }
        }
        if (fd < 0 && (fd = open(path, O_RDONLY)) >= 0) {
            int64_t at = pl.ck.q.n;
            devctl(fd, SB_DCMD_SEEK, &at, sizeof at, NULL);
            if (devctl(fd, SB_DCMD_INFO, &ni, sizeof ni, NULL) != EOK) { close(fd); fd = -1; }
        }
        if (fd >= 0 && ni.gen != pl.ck.gen) {
            int64_t id = pl.ck.next_beat_id;
            pl_init(&pl, ni.head, ni.gen);
            pl.ck.next_beat_id = id;
            pl.gain = ni.gain;
            int64_t at = ni.head;
            devctl(fd, SB_DCMD_SEEK, &at, sizeof at, NULL);
        }

        int16_t buf[2048];
        ssize_t got;
        do {   /* one read per tick; more only while a full buffer comes back */
            if (fd < 0) break;
            if ((got = read(fd, buf, sizeof buf)) < 0) { close(fd); fd = -1; break; }   /* ecgd died */
            if (got == 0) break;
            track_flat(buf, (int)(got / 2), pl.ck.q.n);
            pl_feed(&pl, buf, (int)(got / 2));
            /* monitoring clock: ms of signal processed (fractions carried in the sample count) */
            int64_t n1 = pl.ck.q.n, n0 = n1 - got / 2;
            uint32_t before = pl.ck.mon_ms;
            pl.ck.mon_ms += (uint32_t)(n1 * 1000 / SB_FS - n0 * 1000 / SB_FS);
            /* PLANTED DEFECT (see the top of this file): "time never goes backwards" */
            if (pl.ck.mon_ms < before) {
                printf("qrsd bed %d: monitoring clock went backwards (%u -> %u): abort\n", g_bed, before, pl.ck.mon_ms);
                fflush(stdout);
                abort();
            }
        } while (got == (ssize_t)sizeof buf);
        pl_classify_pending(&pl, 0);   /* retries beats waiting for beatnet */

        uint64_t t = sb_now_ns();
        if (out.nbeats > 0 || t - last_update > 250000000ull) {
#ifdef SB_RT_TRACE
            int nb = out.nbeats;
#endif
            send_update();
            last_update = t;
            sb_rt(SB_RT_QRS_DONE, g_bed, pl.ck.q.n, nb);
        }
        sb_hello("qrsd", g_bed);

        next.tv_nsec += TICK_NS;
        if (next.tv_nsec >= 1000000000) { next.tv_nsec -= 1000000000; next.tv_sec++; }
#ifdef SB_RT_TRACE
        due = next;
#endif
        clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &next, NULL);
    }
}
