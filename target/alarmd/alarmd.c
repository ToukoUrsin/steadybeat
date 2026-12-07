/*
 * alarmd: alarm manager for the four beds.
 *
 *  - receives beats + detector checkpoints from each qrsd (SB_MSG_UPDATE) and keeps
 *    the latest checkpoint so a restarted qrsd can resume (SB_MSG_RESUME)
 *  - evaluates the alarm rules in signal time (rules modelled on IEC 60601-2-27;
 *    this is a demonstration, not a medical device)
 *  - watchdog: if a detector stops reporting for 1.5 s it raises DETECTOR DOWN and
 *    asks faultd to kill it so SLM restarts it
 *  - serves snapshots to gatewayd (SB_MSG_SNAPSHOT)
 *
 * All of its state lives in shared memory, so alarmd itself can crash and be
 * restarted by SLM without forgetting active alarms, beat history or checkpoints.
 *
 *  - blind time: per bed, every gap of more than 0.5 s between two updates (the time in
 *    which no alarm rule could run for that bed) is added up, across its own restarts
 *  - crash-loop breaker: when a bed's detector asks to resume 3 times within 30 s from
 *    (nearly) the same point, the checkpoint is the likely cause: it is withheld once and
 *    the detector starts fresh
 */
#include <errno.h>
#include <signal.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/dispatch.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <sys/stat.h>

#include "sbtrace.h"
#include "steadybeat.h"

#define SHM_NAME    "/steadybeat-alarm"
#define SHM_MAGIC   0x53424132u
#define BEAT_RING   1024
#define EV_RING     256
#define TICK_NS     200000000          /* 200 ms rule / watchdog tick */
#define ON_TIME_MS  10000              /* time-to-alarm limit used for "on time" */
#define ASYSTOLE_S  4
#define WATCHDOG_NS 1500000000ull
#define SIGNAL_DOWN_NS 2000000000ull       /* no new samples for 2 s: a restarting driver back within that is not an alarm */
#define RATE_HOLD_S 10                     /* BRADY and TACHY stay on at least 10 s: no chatter on irregular rhythms */
#define VTACH_HOLD_S 10                    /* V-TACH also clears after 10 s without a fast run of 4 V beats */
#define BLIND_NS    500000000ull           /* an update gap longer than this (twice the slowest normal update interval) is time with no alarm evaluation */
#define LOOP_NS     30000000000ull         /* crash-loop breaker: 3 resumes within 30 s ... */
#define LOOP_SPAN   (SB_FS / 4)            /* ... from (nearly) the same checkpoint: a detector that dies before
                                                saving a newer one. Manual kills a second apart resume from newer
                                                checkpoints each time and do not trip it. */

typedef struct {
    uint32_t ck_seq;                   /* checkpoint double buffer: slot[ck_seq & 1] is valid */
    uint32_t qrsd_starts, resumed;
    int32_t  pid, classifier_ok;
    uint64_t t0_ns, last_update_ns, n_change_ns, last_kick_ns;
    int64_t  n, last_qrs, flat_since;
    int64_t  beats_total, v_total, unclassified, id_gaps, id_dups, last_beat_id;
    int32_t  rr[8];
    int32_t  rr_n;
    int32_t  hr;
    /* rule state */
    uint32_t active;
    int32_t  vrun, nonv;
    int64_t  vrun_r[4];
    int64_t  vt_last_r;                /* last beat that completed a fast V run */
    int64_t  brady_r, tachy_r;         /* beat that raised BRADY / TACHY: a rate alarm stays on at least RATE_HOLD_S */
    int64_t  asys_qrs;
    int64_t  flat_last;                /* last sample known to be flat (lead off), 0 if never */
    int64_t  restart_n;                /* sample at which the current qrsd instance first reported */
    uint32_t gen, gen_seen;            /* ECG record generation of the last update */
    /* events */
    int64_t  events_total, alarms_raised, alarms_on_time;
    int32_t  max_latency_ms;
    int32_t  pad;
    /* blind time and the crash-loop breaker */
    uint64_t seen_ns;                  /* last update, never reset on a restart */
    uint64_t blind_ns;
    uint64_t resume_ns[3];
    int64_t  resume_n[3];
    uint32_t nresume, breaker_trips;
    uint32_t warp_ms, max_gap_ms;      /* pending monitoring-clock warp for the detector (recall replay); longest update gap */
    sb_beat_t  beats[BEAT_RING];
    sb_event_t events[EV_RING];
    sb_checkpoint_t slot[2];
} bed_t;

typedef struct {
    uint32_t magic;
    uint32_t alarmd_starts;
    bed_t    bed[SB_NBEDS];
} shm_t;

static shm_t *g;
static int g_fault = -1;

static void event(bed_t *b, int type, int on, int64_t trigger, int value) {
    uint64_t now = sb_now_ns();
    sb_event_t *e = &b->events[b->events_total % EV_RING];
    e->id = b->events_total;
    e->type = type;
    e->on = on;
    e->trigger = trigger;
    e->wall_ns = now;
    e->value = value;
    e->latency_ms = -1;
    if (on && trigger >= 0 && b->t0_ns) {
        /* time from the acquisition of the sample that completed the condition */
        uint64_t acq = b->t0_ns + (uint64_t)trigger * 1000000000ull / SB_FS;
        int64_t lat = (int64_t)(now - acq) / 1000000;
        e->latency_ms = (int32_t)lat;
        b->alarms_raised++;
        if (lat <= ON_TIME_MS) b->alarms_on_time++;
        if (lat > b->max_latency_ms) b->max_latency_ms = (int32_t)lat;
    }
    if (on) b->active |= 1u << type;
    else b->active &= ~(1u << type);
    __atomic_store_n(&b->events_total, b->events_total + 1, __ATOMIC_RELEASE);
    if (trigger >= 0 && e->latency_ms >= 0)
        printf("alarmd: bed %d %s %s (trigger sample %lld, latency %d ms)\n", (int)(b - g->bed) + 1,
               SB_ALARM_NAME[type], on ? "ON" : "off", (long long)trigger, e->latency_ms);
    else /* technical alarms and clears have no triggering beat */
        printf("alarmd: bed %d %s %s\n", (int)(b - g->bed) + 1, SB_ALARM_NAME[type], on ? "ON" : "off");
    fflush(stdout);
}

static inline int is_on(const bed_t *b, int type) { return (b->active >> type) & 1; }

static void raise_if(bed_t *b, int type, int cond, int64_t trigger, int value) {
    if (cond && !is_on(b, type)) event(b, type, 1, trigger, value);
}
static void clear_if(bed_t *b, int type, int cond, int value) {
    if (cond && is_on(b, type)) event(b, type, 0, -1, value);
}

static volatile sig_atomic_t g_hang;
static void on_usr1(int sig) { (void)sig; g_hang = 1; }

static void beat_rules(bed_t *b, const sb_beat_t *bt) {
    sb_rt(SB_RT_AL_BEAT, (int)(b - g->bed) + 1, bt->id, bt->r);
    if (bt->rr > 0 && b->flat_last > 0 && bt->r - bt->rr <= b->flat_last) {
        /* this RR interval spans a lead-off stretch: it is not a heart rate. Start the average again */
        b->rr_n = 0;
    } else if (bt->rr > 0) {
        b->rr[b->rr_n % 8] = bt->rr;
        b->rr_n++;
    }
    if (b->rr_n >= 8) {
        int64_t s = 0;
        for (int i = 0; i < 8; i++) s += b->rr[i];
        b->hr = (int32_t)(60 * SB_FS * 8 / s);
        if (b->hr < 50 && !is_on(b, SB_AL_BRADY)) b->brady_r = bt->r;
        raise_if(b, SB_AL_BRADY, b->hr < 50, bt->r, b->hr);
        clear_if(b, SB_AL_BRADY, b->hr >= 55 && bt->r - b->brady_r > RATE_HOLD_S * SB_FS, b->hr);
        if (b->hr > 140 && !is_on(b, SB_AL_TACHY)) b->tachy_r = bt->r;
        raise_if(b, SB_AL_TACHY, b->hr > 140, bt->r, b->hr);
        clear_if(b, SB_AL_TACHY, b->hr <= 130 && bt->r - b->tachy_r > RATE_HOLD_S * SB_FS, b->hr);
    }
    if (bt->cls == 'V') {
        b->vrun_r[b->vrun % 4] = bt->r;
        b->vrun++;
        b->nonv = 0;
        if (b->vrun >= 4) {
            int64_t first = b->vrun_r[(b->vrun - 4) % 4];
            int rate = (int)(60 * SB_FS * 3 / (bt->r - first > 0 ? bt->r - first : 1));
            if (rate > 100) b->vt_last_r = bt->r;
            raise_if(b, SB_AL_VTACH, rate > 100, bt->r, rate);
        }
        clear_if(b, SB_AL_VTACH, bt->r - b->vt_last_r > VTACH_HOLD_S * SB_FS, b->hr);
    } else if (bt->cls != '?') {
        b->vrun = 0;
        b->nonv++;
        clear_if(b, SB_AL_VTACH, b->nonv >= 8 || bt->r - b->vt_last_r > VTACH_HOLD_S * SB_FS, b->hr);
    }
}

static void on_update(int bedno, const sb_update_t *u) {
    bed_t *b = &g->bed[bedno];
    uint64_t now = sb_now_ns();
    if (b->seen_ns && now - b->seen_ns > BLIND_NS) b->blind_ns += now - b->seen_ns;
    if (b->seen_ns && (now - b->seen_ns) / 1000000ull > b->max_gap_ms) b->max_gap_ms = (uint32_t)((now - b->seen_ns) / 1000000ull);
    b->seen_ns = now;
    /* checkpoint first, into the slot that is not current */
    uint32_t seq = b->ck_seq;
    b->slot[(seq + 1) & 1] = u->ck;
    __atomic_store_n(&b->ck_seq, seq + 1, __ATOMIC_RELEASE);

    b->pid = u->pid;
    b->classifier_ok = u->classifier_ok;
    b->t0_ns = u->t0_ns;
    if (u->qrsd_starts != b->qrsd_starts) b->restart_n = u->n;
    if (b->gen_seen && u->ck.gen != b->gen) {
        /* a new patient on this bed: the old heart rate and rhythm alarms are not about them */
        b->rr_n = 0; b->hr = 0; b->vrun = 0; b->nonv = 0; b->flat_last = 0;
        clear_if(b, SB_AL_VTACH, 1, 0);
        clear_if(b, SB_AL_TACHY, 1, 0);
        clear_if(b, SB_AL_BRADY, 1, 0);
        clear_if(b, SB_AL_ASYSTOLE, 1, 0);
    }
    b->gen = u->ck.gen;
    b->gen_seen = 1;
    b->qrsd_starts = u->qrsd_starts;
    b->resumed = u->resumed;
    if (u->n != b->n) b->n_change_ns = now;
    b->n = u->n;
    b->last_update_ns = now;
    clear_if(b, SB_AL_DETECTOR_DOWN, 1, 0);
    clear_if(b, SB_AL_SIGNAL_DOWN, b->n_change_ns == now, 0);

    for (int i = 0; i < u->nbeats && i < SB_UPDATE_BEATS; i++) {
        const sb_beat_t *bt = &u->beats[i];
        if (bt->id <= b->last_beat_id) { b->id_dups++; continue; }
        if (bt->id > b->last_beat_id + 1) b->id_gaps += bt->id - b->last_beat_id - 1;
        b->beats[bt->id % BEAT_RING] = *bt;
        b->last_beat_id = bt->id;
        b->beats_total++;
        if (bt->cls == 'V') b->v_total++;
        if (bt->cls == '?') b->unclassified++;
        beat_rules(b, bt);
    }

    /* lead off: technical alarm, and no asystole while there is no signal */
    b->flat_since = u->flat_since;
    if (u->flat_since >= 0) b->flat_last = u->n;
    raise_if(b, SB_AL_LEADOFF, u->flat_since >= 0, u->flat_since >= 0 ? u->flat_since + SB_FS : -1, 0);
    if (u->flat_since >= 0) {
        /* no signal, so no rhythm: the rate and rhythm alarms from before the lead came off are not current */
        b->rr_n = 0; b->hr = 0; b->vrun = 0; b->nonv = 0;
        clear_if(b, SB_AL_VTACH, 1, 0);
        clear_if(b, SB_AL_TACHY, 1, 0);
        clear_if(b, SB_AL_BRADY, 1, 0);
    }
    /* a restarted detector needs a second of samples before it can say the signal is back */
    clear_if(b, SB_AL_LEADOFF, u->flat_since < 0 && u->n - b->restart_n >= SB_FS, 0);
    raise_if(b, SB_AL_CLASSIFIER_DOWN, !u->classifier_ok, -1, 0);
    clear_if(b, SB_AL_CLASSIFIER_DOWN, u->classifier_ok, 0);

    b->last_qrs = u->last_qrs;
    /* asystole: no beat for 4 s of real signal (time with the lead off does not count) */
    int64_t since = u->last_qrs > b->flat_last ? u->last_qrs : b->flat_last;
    if (u->last_qrs >= 0 && u->flat_since < 0 && u->n - since >= ASYSTOLE_S * SB_FS && !is_on(b, SB_AL_ASYSTOLE)) {
        b->asys_qrs = u->last_qrs;
        event(b, SB_AL_ASYSTOLE, 1, since + ASYSTOLE_S * SB_FS, 0);
    }
    clear_if(b, SB_AL_ASYSTOLE, u->last_qrs != b->asys_qrs || u->flat_since >= 0, b->hr);
}

static void tick(void) {
    uint64_t now = sb_now_ns();
    for (int i = 0; i < SB_NBEDS; i++) {
        bed_t *b = &g->bed[i];
        if (!b->last_update_ns) continue;
        if (now - b->last_update_ns > WATCHDOG_NS) {
            raise_if(b, SB_AL_DETECTOR_DOWN, 1, -1, 0);
            if (now - b->last_kick_ns > 3000000000ull) {
                /* the detector is alive but silent: have faultd kill it so SLM restarts it */
                b->last_kick_ns = now;
                sb_crash_t m;
                memset(&m, 0, sizeof m);
                m.h.type = SB_MSG_CRASH;
                m.h.bed = i + 1;
                strcpy(m.name, "qrsd");
                m.mode = SB_CRASH_WATCHDOG;
                m.pad = (int32_t)((now - b->last_update_ns) / 1000000ull);   /* silent for, ms */
                sb_crash_reply_t rep;
                sb_send(SB_NAME_FAULT, &g_fault, &m, sizeof m, &rep, sizeof rep);
            }
        } else if (now - b->last_update_ns < 500000000ull && now - b->n_change_ns > SIGNAL_DOWN_NS) {
            /* the detector reports, but no new samples reach it */
            raise_if(b, SB_AL_SIGNAL_DOWN, 1, -1, 0);
        }
    }
    sb_hello("alarmd", 0);   /* a pulse after the first: never waits for faultd (steadybeat.h, SB_PULSE_HELLO) */
}

static void snapshot(int bedno, const sb_snapshot_t *s, sb_snapshot_reply_t *r) {
    bed_t *b = &g->bed[bedno];
    memset(r, 0, sizeof *r);
    r->hr = b->hr;
    r->active = b->active;
    r->beats_total = b->beats_total;
    r->v_total = b->v_total;
    r->last_beat_id = b->last_beat_id;
    r->detector_n = b->n;
    r->alarms_raised = b->alarms_raised;
    r->alarms_on_time = b->alarms_on_time;
    r->beats_unclassified = b->unclassified;
    r->id_gaps = b->id_gaps;
    r->id_dups = b->id_dups;
    r->alarmd_starts = g->alarmd_starts;
    r->qrsd_starts = b->qrsd_starts;
    r->resumed = b->resumed;
    r->max_latency_ms = b->max_latency_ms;
    r->t0_ns = b->t0_ns;
    r->det_start = b->ck_seq ? b->slot[b->ck_seq & 1].q.start : -1;
    uint64_t now = sb_now_ns(), open_gap = b->seen_ns && now - b->seen_ns > BLIND_NS ? now - b->seen_ns : 0;
    r->blind_ms = (int64_t)((b->blind_ns + open_gap) / 1000000ull);
    r->breaker_trips = b->breaker_trips;
    r->max_gap_ms = b->max_gap_ms;
    int64_t from = s->since_beat + 1;
    if (from < b->last_beat_id + 1 - SB_SNAP_BEATS) from = b->last_beat_id + 1 - SB_SNAP_BEATS;
    if (from < 0) from = 0;
    for (int64_t id = from; id <= b->last_beat_id; id++) r->beats[r->nbeats++] = b->beats[id % BEAT_RING];
    int64_t ef = s->since_event + 1;
    if (ef < b->events_total - SB_SNAP_EVENTS) ef = b->events_total - SB_SNAP_EVENTS;
    if (ef < 0) ef = 0;
    for (int64_t id = ef; id < b->events_total; id++) r->events[r->nevents++] = b->events[id % EV_RING];
}

/* crash-loop breaker: called for each resume request that has a checkpoint to give */
static int breaker(bed_t *b, int64_t n) {
    uint64_t now = sb_now_ns();
    int k = b->nresume % 3;
    b->resume_ns[k] = now;
    b->resume_n[k] = n;
    b->nresume++;
    if (b->nresume < 3) return 0;
    int64_t lo = n, hi = n;
    for (int i = 0; i < 3; i++) {
        if (now - b->resume_ns[i] > LOOP_NS) return 0;
        if (b->resume_n[i] < lo) lo = b->resume_n[i];
        if (b->resume_n[i] > hi) hi = b->resume_n[i];
    }
    if (hi - lo > LOOP_SPAN) return 0;
    b->nresume = 0;
    b->breaker_trips++;
    return 1;
}

static void map_shm(void) {
    int fd = shm_open(SHM_NAME, O_RDWR | O_CREAT, 0600);
    if (fd < 0) { perror("shm_open"); exit(1); }
    struct stat st;
    fstat(fd, &st);
    int fresh = st.st_size < (off_t)sizeof(shm_t);
    if (fresh && ftruncate(fd, sizeof(shm_t)) < 0) { perror("ftruncate"); exit(1); }
    g = mmap(NULL, sizeof(shm_t), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (g == MAP_FAILED) { perror("mmap"); exit(1); }
    close(fd);
    if (fresh || g->magic != SHM_MAGIC) {
        memset(g, 0, sizeof *g);
        for (int i = 0; i < SB_NBEDS; i++) {
            g->bed[i].last_beat_id = -1;
            g->bed[i].last_qrs = -1;
            g->bed[i].asys_qrs = -1;
        }
        g->magic = SHM_MAGIC;
    }
    g->alarmd_starts++;
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 1024);  /* one write per line: the console is shared with SLM */
    int prio = 28, opt;
    while ((opt = getopt(argc, argv, "p:")) != -1)
        if (opt == 'p') prio = atoi(optarg);
    signal(SIGUSR1, on_usr1);
    map_shm();
    name_attach_t *att = name_attach(NULL, SB_NAME_ALARM, 0);
    if (!att) { perror("name_attach"); return 1; }
    sb_sched(SCHED_FIFO, &prio);
    sb_rt_proc(SB_RT_C_ALARMD, 0);

    /* restarted while detectors were running: give them a fresh watchdog window */
    uint64_t now = sb_now_ns();
    for (int i = 0; i < SB_NBEDS; i++)
        if (g->bed[i].last_update_ns) g->bed[i].last_update_ns = g->bed[i].n_change_ns = now;

    int self = ConnectAttach(0, 0, att->chid, _NTO_SIDE_CHANNEL, 0);
    struct sigevent ev;
    SIGEV_PULSE_INIT(&ev, self, prio, _PULSE_CODE_MINAVAIL, 0);
    timer_t tid;
    timer_create(CLOCK_MONOTONIC, &ev, &tid);
    struct itimerspec its = {.it_value = {0, TICK_NS}, .it_interval = {0, TICK_NS}};
#ifdef SB_RT_TRACE
    uint64_t tick_set = sb_now_ns();   /* expiry k is due at tick_set + k * TICK_NS */
#endif
    timer_settime(tid, 0, &its, NULL);
    printf("alarmd: start #%u, serving %s\n", g->alarmd_starts, SB_NAME_ALARM);
    fflush(stdout);

    static union {
        struct _pulse pulse;
        sb_hdr_t h;
        struct _io_connect connect;
        sb_update_t update;
        sb_resume_t resume;
        sb_snapshot_t snap;
        sb_warp_t warp;
    } msg;
    static sb_snapshot_reply_t snap;
    static sb_resume_reply_t rr;
    for (;;) {
        rcvid_t rcvid = MsgReceive(att->chid, &msg, sizeof msg, NULL);
        if (g_hang) for (;;) pause();   /* injected hang: alive, but answers no one (faultd's watchdog catches it) */
        if (rcvid == -1) continue;
        if (rcvid == 0) {
            if (msg.pulse.code == _PULSE_CODE_DISCONNECT) ConnectDetach(msg.pulse.scoid);
            else if (msg.pulse.code == _PULSE_CODE_MINAVAIL) {
#ifdef SB_RT_TRACE
                uint64_t tn = sb_now_ns();
                int64_t k = (int64_t)((tn - tick_set + TICK_NS / 2) / TICK_NS);
                sb_rt_at(tn, SB_RT_AL_TICK, 0, (int64_t)(tick_set + (uint64_t)k * TICK_NS), k);
#endif
                tick();
            }
            continue;
        }
        if (msg.h.type == _IO_CONNECT) { MsgReply(rcvid, EOK, NULL, 0); continue; }
        int bed = msg.h.bed - 1;
        if (bed < 0 || bed >= SB_NBEDS) { MsgError(rcvid, EINVAL); continue; }
        switch (msg.h.type) {
        case SB_MSG_UPDATE: {
            sb_rt(SB_RT_AL_RECV, bed + 1, msg.update.n, msg.update.nbeats);
            sb_update_reply_t ur = {.warp_ms = g->bed[bed].warp_ms};
            g->bed[bed].warp_ms = 0;
            MsgReply(rcvid, EOK, &ur, sizeof ur);   /* reply first: qrsd must not wait on rule evaluation */
            on_update(bed, &msg.update);
            sb_rt(SB_RT_AL_DONE, bed + 1, msg.update.n, msg.update.nbeats);
            break;
        }
        case SB_MSG_WARP:
            g->bed[bed].warp_ms = msg.warp.warp_ms;
            printf("alarmd: bed %d: monitoring clock warp to %u ms before the wrap requested\n", bed + 1, msg.warp.warp_ms);
            fflush(stdout);
            MsgReply(rcvid, EOK, NULL, 0);
            break;
        case SB_MSG_RESUME: {
            bed_t *b = &g->bed[bed];
            memset(&rr, 0, sizeof rr);
            rr.qrsd_starts = b->qrsd_starts;
            rr.resumed = b->resumed;
            if (b->ck_seq) {
                rr.ck = b->slot[b->ck_seq & 1];
                rr.ok = rr.ck.valid;
                if (rr.ok && breaker(b, rr.ck.q.n)) {
                    rr.ok = 0;
                    rr.refused = 1;
                    printf("alarmd: bed %d: detector asked to resume from sample %lld 3 times in 30 s: crash loop, "
                           "checkpoint withheld (breaker trip #%u)\n", bed + 1, (long long)rr.ck.q.n, b->breaker_trips);
                    fflush(stdout);
                }
            }
            MsgReply(rcvid, EOK, &rr, sizeof rr);
            break;
        }
        case SB_MSG_SNAPSHOT:
            snapshot(bed, &msg.snap, &snap);
            MsgReply(rcvid, EOK, &snap, sizeof snap);
            break;
        default:
            MsgError(rcvid, ENOSYS);
        }
    }
}
