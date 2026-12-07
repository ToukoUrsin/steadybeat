/*
 * Steadybeat: shared definitions for the QNX processes.
 *
 *   ecgd     resource manager: /dev/ecg/1..4, one per bed (ring buffer in shared memory)
 *   qrsd     one per bed: QRS detection + beat features; checkpoints to alarmd
 *   beatnet  beat classifier server (message passing)
 *   alarmd   alarm manager: beat history, alarm rules, detector watchdog (state in shared memory)
 *   faultd   the only process allowed to signal others: fault injection + component registry
 *   gatewayd TCP bridge to the outside world (no ability to touch other processes)
 */
#ifndef STEADYBEAT_H
#define STEADYBEAT_H

#include <stdint.h>
#include <time.h>
#ifdef __QNX__
#include <sys/iomsg.h>
#include <devctl.h>
#else   /* host builds (sbreplay) only need the data types */
#define _IO_MAX 0x1ff
#define __DIOF(c, n, t) (n)
#define __DIOT(c, n, t) (n)
#endif

#include "beatfeat.h"
#include "qrs.h"

#define SB_NBEDS        4
#define SB_FS           360
#define SB_RING         16384          /* samples per bed in the ecgd ring (45 s) */
#define SB_FIFO_MAX     (30 * SB_FS)   /* simulated front-end DMA ring: 30 s survive a driver outage */
#define SB_DATA_DIR     "/data/steadybeat/ecg"

#define SB_NAME_BEATNET "steadybeat/beatnet"
#define SB_NAME_ALARM   "steadybeat/alarm"
#define SB_NAME_FAULT   "steadybeat/fault"

/* ---------- ecgd devctl ---------- */
typedef struct {
    char     record[16];
    uint32_t fs;
    int32_t  gain;
    int64_t  head;        /* next sample index to be acquired */
    int64_t  oldest;      /* oldest sample index still in the ring */
    int64_t  lost;        /* samples lost while the driver was down longer than the FIFO */
    uint64_t t0_ns;       /* CLOCK_MONOTONIC time of sample index 0 */
    uint32_t gen;         /* increments when the record changes */
    uint32_t noise;       /* injected artifact mode */
    uint32_t driver_starts;
    uint32_t pad;
    int64_t  rec_start;   /* sample index at which the current record started (record sample = (i - rec_start) mod length) */
    int64_t  rec_len;     /* record length in samples */
} sb_ecg_info_t;

#define SB_DCMD_INFO       __DIOF(_DCMD_MISC, 0x51, sb_ecg_info_t)
#define SB_DCMD_SEEK       __DIOT(_DCMD_MISC, 0x52, int64_t)
#define SB_DCMD_SET_RECORD __DIOT(_DCMD_MISC, 0x53, char[16])
#define SB_DCMD_NOISE      __DIOT(_DCMD_MISC, 0x54, uint32_t)

enum { SB_NOISE_NONE = 0, SB_NOISE_MOTION = 1, SB_NOISE_LEADOFF = 2 };

/* ---------- message passing ---------- */
enum {
    SB_MSG_CLASSIFY = _IO_MAX + 0x100,   /* qrsd -> beatnet */
    SB_MSG_UPDATE,                       /* qrsd -> alarmd: new beats + checkpoint + progress */
    SB_MSG_RESUME,                       /* qrsd -> alarmd: last checkpoint for my bed */
    SB_MSG_SNAPSHOT,                     /* gatewayd -> alarmd */
    SB_MSG_HELLO,                        /* everyone -> faultd: the first hello on a connection (then pulses, below) */
    SB_MSG_CRASH,                        /* gatewayd/alarmd -> faultd */
    SB_MSG_STATUS,                       /* gatewayd -> faultd */
    SB_MSG_ECGCTL,                       /* gatewayd -> faultd -> ecgd (record / lead-off) */
    SB_MSG_WARP,                         /* faultd -> alarmd: advance a bed's monitoring clock (recall replay) */
};

typedef struct { uint16_t type; uint16_t bed; uint32_t pad; } sb_hdr_t;

typedef struct { sb_hdr_t h; float feat[BF_NFEAT]; } sb_classify_t;
typedef struct { int32_t cls; float prob[5]; } sb_classify_reply_t;

/* qrsd's complete state, enough to resume bit-exact after a crash */
#define SB_PENDING_MAX 8
typedef struct {
    uint32_t   gen;           /* ecg record generation this state belongs to */
    uint32_t   valid;
    int64_t    next_beat_id;
    qrs_t      q;             /* detector (q.n = next sample to read) */
    beatfeat_t bf;            /* classifier feature state (template, RR history) */
    int64_t    last_r;        /* R index of the last classified beat (-1 if none) */
    int32_t    npending;      /* detected but not yet classified beats */
    uint32_t   mon_ms;        /* monitoring time in ms, 32 bits: wraps after 2^32 ms = 49.7 days (qrsd) */
    int64_t    pending_r[SB_PENDING_MAX];
    int32_t    pending_sb[SB_PENDING_MAX];
} sb_checkpoint_t;

typedef struct {
    int64_t id;
    int64_t r;            /* sample index of the R peak */
    int32_t rr;           /* samples since previous beat */
    char    cls;          /* N S V F Q, or '?' when the classifier was unavailable */
    uint8_t searchback;
    uint8_t pad[2];
} sb_beat_t;

#define SB_UPDATE_BEATS 128   /* qrsd outbox: about 100 s of beats while alarmd is restarting */
typedef struct {
    sb_hdr_t h;
    int32_t  pid;
    int32_t  classifier_ok;
    uint64_t t0_ns;          /* CLOCK_MONOTONIC time of sample index 0 (from ecgd) */
    int64_t  n;              /* next sample the detector will read */
    int64_t  last_qrs;       /* last detected R peak (classified or not), -1 if none */
    int64_t  flat_since;     /* first sample of a flat (lead-off) stretch, -1 if signal present */
    uint32_t qrsd_starts;    /* how many times qrsd for this bed has started */
    uint32_t resumed;        /* starts that resumed from a checkpoint */
    int32_t  nbeats;
    int32_t  pad;
    sb_beat_t beats[SB_UPDATE_BEATS];
    sb_checkpoint_t ck;      /* state after the beats above */
} sb_update_t;
/* alarmd's reply to an update: warp_ms > 0 asks qrsd to set its 32-bit monitoring clock to
   warp_ms before it wraps (recall replay: a counter rollover after 49.7 days, without waiting 49.7 days) */
typedef struct { uint32_t warp_ms; uint32_t pad; } sb_update_reply_t;
typedef struct { sb_hdr_t h; } sb_resume_t;
/* refused: alarmd's crash-loop breaker withheld the checkpoint (ck still carries next_beat_id) */
typedef struct { int32_t ok; uint32_t qrsd_starts; uint32_t resumed; int32_t refused; sb_checkpoint_t ck; } sb_resume_reply_t;
typedef struct { sb_hdr_t h; uint32_t warp_ms; uint32_t pad; } sb_warp_t;

/* alarms */
enum {
    SB_AL_ASYSTOLE = 0, SB_AL_VTACH, SB_AL_BRADY, SB_AL_TACHY,
    SB_AL_DETECTOR_DOWN, SB_AL_CLASSIFIER_DOWN, SB_AL_SIGNAL_DOWN, SB_AL_LEADOFF,
    SB_AL_COUNT
};
static const char *const SB_ALARM_NAME[SB_AL_COUNT] = {
    "ASYSTOLE", "V-TACH", "BRADY", "TACHY",
    "DETECTOR DOWN", "CLASSIFIER DOWN", "SIGNAL DOWN", "LEAD OFF",
};

typedef struct {
    int64_t  id;
    uint32_t type;        /* SB_AL_* */
    uint32_t on;          /* 1 = raised, 0 = cleared */
    int64_t  trigger;     /* sample index whose arrival completed the condition (-1 if n/a) */
    uint64_t wall_ns;     /* CLOCK_MONOTONIC when alarmd raised / cleared it */
    int32_t  latency_ms;  /* raise time - acquisition time of the trigger sample (-1 if n/a) */
    int32_t  value;       /* e.g. heart rate */
} sb_event_t;

#define SB_SNAP_BEATS  96
#define SB_SNAP_EVENTS 16
typedef struct { sb_hdr_t h; int64_t since_beat; int64_t since_event; } sb_snapshot_t;
typedef struct {
    int32_t   hr;              /* bpm, 0 if unknown */
    uint32_t  active;          /* bitmask of active alarms */
    int64_t   beats_total;
    int64_t   v_total;
    int64_t   last_beat_id;
    int64_t   detector_n;      /* last progress reported by qrsd */
    int32_t   nbeats, nevents;
    int64_t   alarms_raised, alarms_on_time;
    int64_t   beats_unclassified;  /* emitted with '?' because beatnet was down too long */
    int64_t   id_gaps;         /* beat ids skipped (beats lost) */
    int64_t   id_dups;         /* beat ids received twice */
    uint32_t  alarmd_starts;
    uint32_t  qrsd_starts;
    uint32_t  resumed;
    int32_t   max_latency_ms;
    uint64_t  t0_ns;
    int64_t   det_start;       /* first sample the current detector run started from */
    int64_t   blind_ms;        /* total time alarmd got no update for this bed for more than 0.5 s (incl. an open gap) */
    uint32_t  breaker_trips;   /* checkpoints refused by the crash-loop breaker */
    uint32_t  max_gap_ms;      /* longest time between two updates from this bed's detector */
    sb_beat_t beats[SB_SNAP_BEATS];
    sb_event_t events[SB_SNAP_EVENTS];
} sb_snapshot_reply_t;

/* faultd */
#define SB_COMP_NAME 16
typedef struct { sb_hdr_t h; char name[SB_COMP_NAME]; int32_t pid; int32_t pad; } sb_hello_t;
/* The once-a-second hello is a heartbeat for faultd's watchdog. Only the first one on a connection
   is a message (SB_MSG_HELLO, MsgSend: it opens the connection and registers name, bed and pid);
   every later one is a pulse (MsgSendPulse), which the kernel queues on faultd's channel without
   blocking the sender. A message blocks its sender until faultd replies, and faultd's one thread
   also runs the watchdog check: on QEMU without KVM, alarmd's hello took 100-317 ms 46 times in
   10 minutes, and alarmd receives nothing while it waits (detector updates and gatewayd's snapshot
   requests queue behind it). A pulse carries 32 bits: which component (SB_HELLO_NAMES) and bed;
   faultd asks the kernel for the sender's pid (ConnectClientInfo on the pulse's scoid), so a
   process cannot speak for another pid.
   Priorities (all builds, FLAT_PRIO=1 included: faultd is the supervisor, not part of the pipeline
   that build compares):
   - SB_FAULTD_TICK_PRIO 15: faultd's 500 ms watchdog timer pulse. Fixed: with
     SIGEV_PULSE_PRIO_INHERIT the check ran at whatever priority faultd's thread last inherited
     from a client (10, 25, 28 and 30 seen). Above gatewayd (10, and 2 once its sporadic budget is
     spent; its find workers too), so a spinning gatewayd (the freeze, a thread storm, any build)
     cannot delay the watchdog that ends it; below every pipeline process (beatnet 20, qrsd 25,
     alarmd 28, ecgd 30), so the check (procfs reads of a silent process) never delays a detector
     cycle in the priority build.
   - SB_HELLO_PRIO 16: heartbeat pulses, one above the timer pulse. A channel delivers pulses in
     priority order, so every heartbeat already queued is counted before the next check runs: a
     component is never judged silent because its heartbeat waited behind the timer pulse. */
#define SB_PULSE_HELLO       1    /* pulse code (_PULSE_CODE_MINAVAIL + 1; faultd's timer uses MINAVAIL) */
#define SB_HELLO_PRIO        16
#define SB_FAULTD_TICK_PRIO  15
enum { SB_HELLO_ECGD = 0, SB_HELLO_QRSD, SB_HELLO_BEATNET, SB_HELLO_ALARMD, SB_HELLO_GATEWAYD, SB_HELLO_NNAMES };
static const char *const SB_HELLO_NAMES[SB_HELLO_NNAMES] = {"ecgd", "qrsd", "beatnet", "alarmd", "gatewayd"};
#define SB_HELLO_VALUE(name_idx, bed) ((name_idx) * 256 + (bed))   /* the pulse's value */
enum { SB_CRASH_SEGV = 0, SB_CRASH_KILL = 1, SB_CRASH_HANG = 2, SB_CRASH_WATCHDOG = 3, SB_CRASH_WARP = 4 };
static const char *const SB_CRASH_NAME[] = {"segv", "kill", "hang", "watchdog", "warp"};
typedef struct { sb_hdr_t h; char name[SB_COMP_NAME]; int32_t mode; int32_t pad; } sb_crash_t;   /* h.bed: 1..4 or 0 */
typedef struct { int32_t ok; int32_t pid; } sb_crash_reply_t;
enum { SB_ECG_NOISE = 0, SB_ECG_RECORD = 1 };
typedef struct { sb_hdr_t h; int32_t op; uint32_t noise; char record[16]; } sb_ecgctl_t;          /* h.bed: 1..4 */

#define SB_MAX_COMPS 16
typedef struct {
    char     name[SB_COMP_NAME];
    int32_t  bed;
    int32_t  pid;
    int32_t  starts;       /* how many times it has registered (1 = never restarted) */
    int32_t  crashes;      /* faults injected */
    int32_t  watchdog;     /* restarts requested by the alarmd watchdog */
    int32_t  pad;
    uint64_t last_seen_ns;
    uint64_t last_start_ns;
    uint64_t last_crash_ns;
} sb_comp_t;
typedef struct { sb_hdr_t h; } sb_status_t;
typedef struct { int32_t n; int32_t pad; uint64_t now_ns; sb_comp_t comp[SB_MAX_COMPS]; } sb_status_reply_t;

/* client side helpers (sbclient.c) */
int  sb_connect(const char *name, int *coid);               /* (re)connect if *coid < 0 */
int  sb_send(const char *name, int *coid, const void *msg, int len, void *reply, int rlen);
/* gatewayd only: the same with a kernel timeout on the SEND and REPLY states (TimerTimeout); fails with
   ETIMEDOUT and keeps the connection. The REPLY phase is bounded only on channels without _NTO_CHF_UNBLOCK */
int  sb_send_timeout(const char *name, int *coid, const void *msg, int len, void *reply, int rlen, uint64_t timeout_ns);
void sb_hello(const char *comp, int bed);                    /* rate-limited to 1/s per component; a pulse after the first */
#ifdef __QNX__
#include <sys/procfs.h>
int  sb_maps(procfs_mapinfo **out);                          /* this process's mappings (malloc'd) */
void sb_maps_keep(void);                                     /* keep /proc/self/as open across a privilege drop */
int  sb_self_as(void);                                       /* that descriptor (for DCMD_PROC_TIDSTATUS on our own threads) */
uint64_t sb_limit_memory(uint64_t headroom);                 /* RLIMIT_AS = mapped now + headroom */
#endif
#define SB_MEM_HEADROOM (16u << 20)   /* the same 16 MB above the steady footprint in both builds */

static inline uint64_t sb_now_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + ts.tv_nsec;
}

#endif
