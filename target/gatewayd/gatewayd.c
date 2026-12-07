/*
 * gatewayd: the only network-facing process.
 *
 * Serves one TCP client (the web server on the host) with newline-delimited JSON:
 *   {"t":"ecg",...}    ECG samples for each bed (decimated to 180 Hz)
 *   {"t":"snap",...}   beats, heart rate, alarms and counters from alarmd
 *   {"t":"status",...} component registry from faultd (pids, restarts, crashes)
 *   {"t":"info",...}   ecgd state per bed
 *   {"t":"probe",...}  results of its own security self-test
 * and accepts commands: {"cmd":"crash","name":"qrsd","bed":2,"mode":"segv"},
 * {"cmd":"noise","bed":1,"mode":2}, {"cmd":"record","bed":1,"name":"203"}, {"cmd":"probe"}.
 *
 * After binding its port it drops to an unprivileged user and gives up every
 * procnto ability, locked. It cannot signal or write to any other component; it
 * can only ask faultd. The probe proves that at run time: it tries to kill alarmd
 * and to open /dev/ecg/1 for writing, and reports the errors it gets back.
 *
 * Recall replay. This file carries three PLANTED DEFECTS and one fault model, each the
 * failure class of real FDA recalls of central stations (data/recalls.json). They are
 * here on purpose, to measure what one bug in the network process costs the patients
 * when it runs in its own process (this build) or in one process with everything else
 * (stationd, the same code built as threads):
 *   - leak: every request it cannot parse leaks 64 KB, and the allocation is not
 *     checked. A flood of bad requests runs it into its memory limit (RLIMIT_AS, the
 *     same 16 MB of headroom in both builds) and it crashes
 *   - rollover: a 32-bit millisecond uptime clock wraps after 49.7 days, and an assert
 *     that time never goes backwards aborts ({"cmd":"warp"} moves the clock near the wrap)
 *   - freeze: the JSON reader loops forever on a \u escape
 *   - scribble (fault model, not a bug in the parser): {"cmd":"scribble","n":N,"seed":S}
 *     does N random 8-byte writes into the memory this process can write, the way a
 *     memory-corruption exploit would
 * and one more for the real-time evidence (evidence/realtime):
 *   - thread storm: {"cmd":"find"} runs on a thread per request (up to 64 at once), so a burst
 *     of find requests that hit the freeze defect is that many threads (up to 64) spinning at once
 *
 * Containment (not defects; see the blocks below "Scheduling" and "Couriers"):
 *   - every gatewayd thread runs under SCHED_SPORADIC at its normal priority with a CPU budget
 *     the kernel enforces: a spinning thread drops to priority 2 once its budget is used, so it
 *     cannot hold the CPU at gatewayd's priority, whatever priorities the other processes have
 *   - every message to alarmd and faultd has a 250 ms kernel timeout (TimerTimeout) and is sent
 *     from a courier thread the main loop waits for no longer than that: a hung alarmd costs the
 *     page its snapshots ({"t":"snap","ok":0}), never its ECG traces
 */
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/procmgr.h>
#include <sys/socket.h>
#include <sys/utsname.h>
#include <sys/wait.h>
#include <unistd.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>
#include <sys/states.h>

#include "sbtrace.h"
#include "steadybeat.h"

#define PORT 7070
#define UID_GATEWAY 101

static int g_client = -1;
/* gatewayd's hello to faultd means "I am doing my job", not just "my loop runs": with a client
   connected it says hello only while it is delivering snapshots that alarmd answered. A gatewayd
   whose memory was scribbled into a state that still loops but no longer delivers goes silent,
   and faultd's watchdog replaces it. */
#define GW_STALL_NS 8000000000ull
static uint64_t g_sent_ns, g_snap_ok_ns;
/* per bed: when alarmd last had nothing new for us, or we forwarded what it had. alarmd counting
   new beats or alarms that never come back to us (say, a scribbled "since" cursor) is a stall too. */
static uint64_t g_flow_ns[SB_NBEDS];
static long long g_bt_seen[SB_NBEDS], g_al_seen[SB_NBEDS];
static int stalled(uint64_t now) {
    if (now - g_sent_ns >= GW_STALL_NS || now - g_snap_ok_ns >= GW_STALL_NS) return 1;
    for (int b = 0; b < SB_NBEDS; b++) if (now - g_flow_ns[b] >= GW_STALL_NS) return 1;
    return 0;
}

/* ---------- Scheduling: SCHED_SPORADIC on every gatewayd thread ----------
   gatewayd is the one process that takes input from the network, so it is the one a bug or an
   attacker can make spin (the freeze and thread-storm defects). Priorities alone protect the
   pipeline only while every pipeline process stays above gatewayd. A sporadic server bounds
   gatewayd itself: each of its threads may run at its normal priority (the one SLM starts it
   at, RR 10) for at most its budget in each replenishment period; then the kernel drops it to
   GW_SS_LOW_PRIO until the budget is replenished. Below that it still gets every CPU cycle no
   one else wants, so it is slowed, never stopped, and faultd's watchdog still sees a spinning
   gatewayd spin (CPU time) and replaces it.
   Numbers:
   - main thread and the two couriers: 4 ms per 40 ms (10%). The main loop's work is one round
     every 200 ms (read four ECG rings, four snapshots, JSON, one TCP write), about 0.1 ms of
     CPU on the KVM guest (pidin times: 30 ms of CPU in 60 s, 300 rounds, with a page connected),
     so its budget per round (20 ms) is some 200 times what it needs;
     when it runs over (the RT trace dump, a TCG emulator) it continues at the low priority.
     A spinning main thread holds the CPU at priority 10 for at most 4 ms in 40, about one
     round-robin slice (4 ms) of the flat build.
   - each find worker: 1 ms per 200 ms (0.5%). Budgets are per thread, so they add up: a storm
     of N spinning workers takes N x budget per period at priority 10. A find request needs far
     less than 1 ms (four open/devctl/close round trips to ecgd), and with 1 ms per 200 ms even
     the 64 workers gatewayd allows take at most 64 ms in 200 ms (32 per cent; 32 workers: 16)
     at its priority: the rest of every 200 ms detector cycle stays free for whatever else runs
     at that priority. The same 4 ms per 40 ms for the workers would let 10 of them fill the CPU.
   - low priority 2: above the idle thread and the priority-1 background load of the RT
     controls, below every Steadybeat and system process (all at 10 or above).
   - max replenishments 8: QNX keeps at most one pending replenishment per sporadic thread and
     refills the budget to its initial value at each one; 8 is only the POSIX bound
     (must be below SS_REPL_MAX).
   NO_SPORADIC=1 image/build.sh (SB_NO_SPORADIC) leaves every thread at SLM's RR 10, as before. */
#define GW_SS_LOW_PRIO          2
#define GW_SS_MAX_REPL          8
#define GW_SS_BUDGET_NS         4000000ll     /* main thread, couriers */
#define GW_SS_PERIOD_NS         40000000ll
#define GW_SS_WORKER_BUDGET_NS  1000000ll     /* each find worker */
#define GW_SS_WORKER_PERIOD_NS  200000000ll
static int g_prio = 10;                       /* gatewayd's normal priority: the one SLM started it at */
static int g_sporadic;                        /* 1 once the main thread runs SCHED_SPORADIC */

#ifndef SB_NO_SPORADIC
static void ss_param(struct sched_param *sp, int64_t budget_ns, int64_t period_ns) {
    memset(sp, 0, sizeof *sp);
    sp->sched_priority = g_prio;
    sp->sched_ss_low_priority = GW_SS_LOW_PRIO < g_prio ? GW_SS_LOW_PRIO : g_prio - 1;
    sp->sched_ss_max_repl = GW_SS_MAX_REPL;
    sp->sched_ss_repl_period.tv_sec = period_ns / 1000000000ll;
    sp->sched_ss_repl_period.tv_nsec = period_ns % 1000000000ll;
    sp->sched_ss_init_budget.tv_sec = budget_ns / 1000000000ll;
    sp->sched_ss_init_budget.tv_nsec = budget_ns % 1000000000ll;
}
#endif

/* the main thread: sporadic at the priority SLM gave it */
static void gw_sched_init(void) {
    struct sched_param cur;
    int pol;
    if (pthread_getschedparam(pthread_self(), &pol, &cur) == EOK) g_prio = cur.sched_priority;
#ifndef SB_NO_SPORADIC
    struct sched_param sp;
    ss_param(&sp, GW_SS_BUDGET_NS, GW_SS_PERIOD_NS);
    int rc = pthread_setschedparam(pthread_self(), SCHED_SPORADIC, &sp);
    g_sporadic = rc == EOK;
    printf("gatewayd: SCHED_SPORADIC priority %d (low %d): %s; budget %lld ms per %lld ms, find workers %lld ms per %lld ms\n",
           g_prio, sp.sched_ss_low_priority, rc == EOK ? "set" : strerror(rc), GW_SS_BUDGET_NS / 1000000,
           GW_SS_PERIOD_NS / 1000000, GW_SS_WORKER_BUDGET_NS / 1000000, GW_SS_WORKER_PERIOD_NS / 1000000);
#else
    printf("gatewayd: NO_SPORADIC build: every thread at policy %d priority %d\n", pol, g_prio);
#endif
    fflush(stdout);
}

/* a new thread's attributes: sporadic with its own budget (inherits the creator's policy if not) */
static void gw_thread_attr(pthread_attr_t *at, size_t stack, int64_t budget_ns, int64_t period_ns) {
    pthread_attr_init(at);
    pthread_attr_setstacksize(at, stack);
#ifndef SB_NO_SPORADIC
    if (g_sporadic) {
        struct sched_param sp;
        ss_param(&sp, budget_ns, period_ns);
        pthread_attr_setinheritsched(at, PTHREAD_EXPLICIT_SCHED);
        pthread_attr_setschedpolicy(at, SCHED_SPORADIC);
        pthread_attr_setschedparam(at, &sp);
    }
#else
    (void)budget_ns; (void)period_ns;
#endif
}

/* ---------- Couriers: every message to alarmd and faultd, with a bounded wait ----------
   sb_send_timeout() puts a 250 ms kernel timeout on the SEND and REPLY states, but on a
   name_attach() channel (_NTO_CHF_UNBLOCK) a timeout in REPLY state only sends the server an
   unblock pulse: a client whose message a hung server has already received stays REPLY-blocked
   until the server replies or dies. alarmd's injected hang (faultd: crash alarmd hang) pauses
   it before MsgReceive, so a client there is SEND-blocked and the timeout frees it; but alarmd
   pausing right after receiving a message, or faultd waiting on alarmd for our warp request,
   would hold us in REPLY. So the main loop never sends itself: one courier thread per server
   does, and the main loop waits for it at most GW_SEND_WAIT_NS. A courier still held by a server
   makes the next request fail at once (ETIMEDOUT) instead of waiting again; it is free when the
   server answers or faultd's watchdog kills the server. The courier also owns the connection,
   so name_open (which talks to the server and has no timeout) never runs on the main loop. */
#define GW_SEND_TIMEOUT_NS 250000000ull
#define GW_SEND_WAIT_NS    (GW_SEND_TIMEOUT_NS + 50000000ull)   /* the courier's own timeout plus scheduling slack */
#define GW_COURIER_SLACK_NS 50000000ull   /* a courier that saw its kernel timeout later than this was itself off the CPU (courier()) */
#define GW_COURIER_STACK   (32 * 1024)   /* like a find worker's: name_open and MsgSend; small, as it counts in the probe's writable memory */
typedef struct {
    const char *server;
    int coid;                     /* owned by the courier thread */
    pthread_t th;
    pthread_mutex_t mu;
    pthread_cond_t cv;
    int busy;                     /* a request is with the courier */
    int posted;                   /* ... and it has not picked it up yet */
    uint64_t seq, done;
    int len, rlen, rc, err;
    union { sb_hdr_t h; sb_snapshot_t snap; sb_status_t status; sb_crash_t crash; sb_ecgctl_t ecgctl; sb_hello_t hello; } msg;
    union { sb_snapshot_reply_t snap; sb_status_reply_t status; sb_crash_reply_t crash; } rep;
    unsigned timeouts;            /* requests that failed with ETIMEDOUT (the kernel timeout, or the wait below) */
    unsigned held;                /* ... of them: the main loop stopped waiting for its courier (held in REPLY) */
    uint64_t post_ns;             /* when the request now with the courier was posted */
    uint64_t abandoned;           /* seq of the last request the main loop stopped waiting for */
    int late_timeout;             /* ... and it then ended in the kernel timeout: reported by the next gw_send */
    int hb_coid;                  /* faultd's courier: the main loop's own connection for heartbeat pulses (gw_hello) */
} gw_courier_t;
static gw_courier_t g_alarmc = {.server = SB_NAME_ALARM, .coid = -1, .hb_coid = -1};
static gw_courier_t g_faultc = {.server = SB_NAME_FAULT, .coid = -1, .hb_coid = -1};

static void *courier(void *arg) {
    gw_courier_t *c = arg;
    pthread_mutex_lock(&c->mu);
    for (;;) {
        while (!c->posted) pthread_cond_wait(&c->cv, &c->mu);
        c->posted = 0;
        uint64_t seq = c->seq;
        pthread_mutex_unlock(&c->mu);
        /* A relative TimerTimeout starts when it is called, not when MsgSend blocks (QNX docs,
           TimerTimeout), and this thread runs at gatewayd's priority 10 (2 once its budget is
           spent): on a busy TCG guest it can lose the CPU between the two for longer than the
           timeout, and MsgSend then fails with ETIMEDOUT at once if alarmd is busy that instant,
           though alarmd never kept the request waiting (seen once per 10 idle minutes, with
           alarmd receiving within a few ms). A kernel timeout that took this thread more than
           GW_COURIER_SLACK_NS beyond the timeout to see is not evidence the server is stuck: send
           once more. A server that is not receiving (alarmd's injected hang) times out again;
           with a courier that got the CPU in time (KVM, and most of the time on TCG) the first
           timeout still counts at once. */
        uint64_t t0 = sb_now_ns();
        int rc = sb_send_timeout(c->server, &c->coid, &c->msg, c->len, c->rlen ? (void *)&c->rep : NULL, c->rlen, GW_SEND_TIMEOUT_NS);
        int e = rc < 0 ? errno : 0;
        if (rc < 0 && e == ETIMEDOUT && sb_now_ns() - t0 > GW_SEND_TIMEOUT_NS + GW_COURIER_SLACK_NS) {
            rc = sb_send_timeout(c->server, &c->coid, &c->msg, c->len, c->rlen ? (void *)&c->rep : NULL, c->rlen, GW_SEND_TIMEOUT_NS);
            e = rc < 0 ? errno : 0;
        }
        /* a hello faultd answered: open the main loop's heartbeat connection if it has none (only
           here, while the main loop waits for or has given up on this request, is hb_coid set;
           only the main loop closes it) */
        int hb = -1;
        if (rc >= 0 && c->msg.h.type == SB_MSG_HELLO) {
            pthread_mutex_lock(&c->mu);
            int need = c->hb_coid < 0;
            pthread_mutex_unlock(&c->mu);
            if (need) hb = name_open(c->server, 0);
        }
        pthread_mutex_lock(&c->mu);
        if (hb >= 0) c->hb_coid = hb;
        c->rc = rc;
        c->err = e;
        if (c->abandoned == seq && rc < 0 && e == ETIMEDOUT) c->late_timeout = 1;
        c->done = seq;
        c->busy = 0;
        pthread_cond_broadcast(&c->cv);
    }
    return NULL;
}

static void courier_start(gw_courier_t *c) {
    pthread_condattr_t ca;
    pthread_condattr_init(&ca);
    pthread_condattr_setclock(&ca, CLOCK_MONOTONIC);
    pthread_mutex_init(&c->mu, NULL);
    pthread_cond_init(&c->cv, &ca);
    pthread_condattr_destroy(&ca);
    pthread_attr_t at;
    gw_thread_attr(&at, GW_COURIER_STACK, GW_SS_BUDGET_NS, GW_SS_PERIOD_NS);
    int rc = pthread_create(&c->th, &at, courier, c);
    pthread_attr_destroy(&at);
    if (rc != EOK) { printf("gatewayd: courier for %s: %s\n", c->server, strerror(rc)); fflush(stdout); exit(1); }
}

/* like sb_send, through the courier: returns within GW_SEND_WAIT_NS. -1 with errno ETIMEDOUT
   when the server did not answer in time (or still holds the previous request, or that request,
   which we stopped waiting for, ended in the kernel timeout after all: then this one is not sent,
   so a server that is not receiving counts as early as if we had waited for it) */
static int gw_send(gw_courier_t *c, const void *msg, int len, void *reply, int rlen) {
    if (len > (int)sizeof c->msg || rlen > (int)sizeof c->rep) { errno = EMSGSIZE; return -1; }
    pthread_mutex_lock(&c->mu);
    if (c->busy) {
        c->timeouts++;
        c->held++;
        pthread_mutex_unlock(&c->mu);
        errno = ETIMEDOUT;
        return -1;
    }
    if (c->late_timeout) {
        c->late_timeout = 0;
        c->timeouts++;
        pthread_mutex_unlock(&c->mu);
        errno = ETIMEDOUT;
        return -1;
    }
    memcpy(&c->msg, msg, len);
    c->len = len;
    c->rlen = rlen;
    c->busy = c->posted = 1;
    uint64_t seq = ++c->seq;
    pthread_cond_broadcast(&c->cv);
    c->post_ns = sb_now_ns();
    uint64_t dl = c->post_ns + GW_SEND_WAIT_NS;
    struct timespec ts = {.tv_sec = (time_t)(dl / 1000000000ull), .tv_nsec = (long)(dl % 1000000000ull)};
    while (c->done != seq)
        if (pthread_cond_timedwait(&c->cv, &c->mu, &ts) == ETIMEDOUT) break;
    if (c->done != seq) {
        c->timeouts++;
        c->held++;
        c->abandoned = seq;
        pthread_mutex_unlock(&c->mu);
        errno = ETIMEDOUT;
        return -1;
    }
    int rc = c->rc, e = c->err;
    if (rc < 0 && e == ETIMEDOUT) c->timeouts++;
    if (rc >= 0 && rlen) memcpy(reply, &c->rep, rlen);
    pthread_mutex_unlock(&c->mu);
    errno = e;
    return rc;
}

/* the request the main loop stopped waiting for is still with the courier: how long since it was
   posted (0: the courier is free, so the server answered or the kernel timeout ended the send) */
static uint64_t gw_inflight_ns(gw_courier_t *c) {
    pthread_mutex_lock(&c->mu);
    uint64_t t = c->busy ? sb_now_ns() - c->post_ns : 0;
    pthread_mutex_unlock(&c->mu);
    return t;
}

/* Does the server have the courier's request? The kernel's state of the courier thread: SEND (the
   server has not received it) or REPLY (received, not answered) is 1. Anything else is 0: the
   courier has not picked the request up yet, or it has its answer (or the kernel timeout) and only
   waits for the CPU, which at gatewayd's priority 10 (2 once its budget is spent) can take seconds
   on a busy TCG guest: right after a page connects, gatewayd's own work (probe, the first 2 s of
   ECG) kept a courier that alarmd had answered from running for 2.7 s. -1: the kernel did not say. */
static int gw_courier_with_server(gw_courier_t *c) {
    int fd = sb_self_as();
    if (fd < 0) return -1;
    procfs_status s;
    memset(&s, 0, sizeof s);
    s.tid = (int)c->th;
    if (devctl(fd, DCMD_PROC_TIDSTATUS, &s, sizeof s, NULL) != EOK || s.tid != (int)c->th) return -1;
    return s.state == STATE_SEND || s.state == STATE_REPLY;
}

/* sb_hello's once-a-second heartbeat to faultd (steadybeat.h, SB_PULSE_HELLO): the first one a
   message through the courier, which then also opens a connection of the main loop's own for the
   heartbeat (name_open talks to faultd and has no timeout, so it never runs here); every later one
   a pulse on that connection, sent from here: MsgSendPulse does not wait for faultd, and the
   heartbeat does not wait for the courier either (a status request faultd has not answered yet
   holds the courier, not the heartbeat). A failed pulse (faultd restarted): close it, and a message
   hello again through the courier, which reconnects. Courier busy then: try again next round. */
static void gw_hello(void) {
    static uint64_t last;
    uint64_t now = sb_now_ns();
    if (last && now - last < 1000000000ull) return;
    pthread_mutex_lock(&g_faultc.mu);
    int idle = !g_faultc.busy, hb = g_faultc.hb_coid;
    pthread_mutex_unlock(&g_faultc.mu);
    if (hb >= 0) {
        if (MsgSendPulse(hb, SB_HELLO_PRIO, SB_PULSE_HELLO, SB_HELLO_VALUE(SB_HELLO_GATEWAYD, 0)) == 0) { last = now; return; }
        name_close(hb);
        pthread_mutex_lock(&g_faultc.mu);
        g_faultc.hb_coid = -1;
        pthread_mutex_unlock(&g_faultc.mu);
    }
    if (!idle) return;
    last = now;
    sb_hello_t m;
    memset(&m, 0, sizeof m);
    m.h.type = SB_MSG_HELLO;
    strncpy(m.name, "gatewayd", sizeof m.name - 1);
    m.pid = getpid();
    gw_send(&g_faultc, &m, sizeof m, NULL, 0);
}

/* while alarmd does not answer: ask again once a second, and say so on the console once */
#define GW_ALARM_RETRY_NS 1000000000ull
/* A request still with the courier when the main loop stops waiting (GW_SEND_WAIT_NS) is late,
   not unanswered. gatewayd's threads run at priority 10 (2 once a sporadic budget is spent) and
   alarmd serves the request at the priority it inherits from the courier, so on a busy CPU the
   round trip waits behind every detector, io-sock and the kernel. On QEMU without KVM (TCG, the
   live site) those keep the CPU about 80% busy at idle, and with a page connected round trips of
   300-925 ms came now and then (traced), with alarmd's own work done in a few ms; the console
   said "alarmd did not answer" about twice a minute while alarmd was fine. Until the request is
   GW_ALARM_LATE_NS old, a round goes without snapshots (the page keeps the last ones) and asks
   again once the courier is free; after that, only while the kernel says alarmd still has it
   (gw_courier_with_server: a courier that has its answer but waits for the CPU is gatewayd's own
   lateness, not alarmd's). 2 s: above every round trip measured on TCG, below faultd's 3 s
   watchdog for a silent server (faultd.c, SERVER_SILENT_NS), so a server that holds the request
   (alarmd hung right after receiving it) is still reported before faultd replaces it.
   A kernel timeout (alarmd not receiving for 250 ms: a hung alarmd sits in pause() before
   MsgReceive) still counts at once, also when the main loop had already stopped waiting for it
   (gw_send, late_timeout); only one the courier itself saw late is tried once more first
   (courier(), GW_COURIER_SLACK_NS). */
#define GW_ALARM_LATE_NS 2000000000ull
static uint64_t g_alarm_retry_ns, g_alarm_silent_ns;
static int g_ecg[SB_NBEDS] = {-1, -1, -1, -1};
static int g_gain[SB_NBEDS];
static int64_t g_ecg_next[SB_NBEDS];
static int64_t g_since_beat[SB_NBEDS], g_since_event[SB_NBEDS];
static char g_out[65536];
static int g_outn;
static int g_ability_rc = -1, g_uid_rc = -1;
static uint64_t g_memcap;
static uint32_t g_warp_ms, g_up_last;
static long g_leaked;
#define DIAG_KEEP (64 * 1024)

/* 32-bit millisecond uptime clock (wraps after 2^32 ms = 49.7 days) */
static uint32_t uptime_ms32(void) { return (uint32_t)(sb_now_ns() / 1000000ull) + g_warp_ms; }

static void flush_out(void) {
    if (g_client < 0 || g_outn == 0) { g_outn = 0; return; }
    int off = 0;
    while (off < g_outn) {
        ssize_t w = send(g_client, g_out + off, g_outn - off, 0);
        if (w <= 0) { close(g_client); g_client = -1; break; }
        off += (int)w;
    }
    if (off == g_outn) g_sent_ns = sb_now_ns();
    g_outn = 0;
}

static void outf(const char *fmt, ...) {
    if ((size_t)g_outn > sizeof g_out - 4096) flush_out();
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(g_out + g_outn, sizeof g_out - g_outn, fmt, ap);
    va_end(ap);
    if (n > 0) g_outn += n < (int)(sizeof g_out - g_outn) ? n : (int)(sizeof g_out - g_outn) - 1;
}

static const char *errname(int e) {
    switch (e) {
    case 0: return "OK";
    case EPERM: return "EPERM";
    case EACCES: return "EACCES";
    case ESRCH: return "ESRCH";
    case EINVAL: return "EINVAL";
    case ENOENT: return "ENOENT";
    default: return strerror(e);
    }
}

static int status(sb_status_reply_t *st) {
    sb_status_t m = {.h = {.type = SB_MSG_STATUS}};
    return gw_send(&g_faultc, &m, sizeof m, st, sizeof *st);
}

static void send_status(void) {
    static sb_status_reply_t st;
    if (status(&st) < 0) { outf("{\"t\":\"status\",\"ok\":0}\n"); return; }
    outf("{\"t\":\"status\",\"ok\":1,\"now\":%llu,\"comp\":[", (unsigned long long)st.now_ns);
    for (int i = 0; i < st.n; i++) {
        const sb_comp_t *c = &st.comp[i];
        char name[SB_COMP_NAME + 1] = {0};
        memcpy(name, c->name, SB_COMP_NAME);
        outf("%s{\"name\":\"%s\",\"bed\":%d,\"pid\":%d,\"starts\":%d,\"crashes\":%d,\"watchdog\":%d,"
             "\"seen_ms\":%lld,\"start_ms\":%lld}",
             i ? "," : "", name, c->bed, c->pid, c->starts, c->crashes, c->watchdog,
             (long long)((st.now_ns - c->last_seen_ns) / 1000000),
             (long long)((st.now_ns - c->last_start_ns) / 1000000));
    }
    outf("]}\n");
}

static void probe(void) {
    /* 1. try to kill alarmd directly */
    static sb_status_reply_t st;
    int target = -1;
    if (status(&st) >= 0)
        for (int i = 0; i < st.n; i++)
            if (strncmp(st.comp[i].name, "alarmd", SB_COMP_NAME) == 0) target = st.comp[i].pid;
#ifdef SB_MONO
    /* one process: alarmd is this process, so the kill would be suicide. Not attempted */
    int kill_err = target > 0 ? EOK : ESRCH;
    target = -target;
#else
    int kill_err = target > 0 ? (kill(target, SIGKILL) == 0 ? 0 : errno) : ESRCH;
#endif
    /* 2. try to open the ECG device for writing (would allow changing a patient's signal) */
    int fd = open("/dev/ecg/1", O_RDWR);
    int open_err = fd >= 0 ? 0 : errno;
    if (fd >= 0) close(fd);
    /* 3. try to fork. Any ordinary user may; only the dropped PROCMGR_AID_FORK ability
       stops it, so this result is the ability lock at work, not the uid */
    pid_t ch = fork();
    int fork_err = ch < 0 ? errno : 0;
    if (ch == 0) _exit(0);
    if (ch > 0) waitpid(ch, NULL, 0);
    /* 4. what memory could a bug in this process write to? (all of it, and how much is shared
       with other processes: in the one-process build that is the patients' data) */
    uint64_t wr = 0, wr_shared = 0;
    procfs_mapinfo *m;
    int k = sb_maps(&m);
    for (int i = 0; i < k; i++)
        if ((m[i].flags & PROT_WRITE) && !(m[i].flags & MAP_PHYS)) {
            wr += m[i].size;
            if ((m[i].flags & MAP_TYPE) == MAP_SHARED) wr_shared += m[i].size;
        }
    if (k > 0) free(m);
    outf("{\"t\":\"probe\",\"writable_kb\":%llu,\"writable_shared_kb\":%llu,\"uid\":%d,\"setuid\":%d,\"abilities_dropped\":%d,"
         "\"kill\":{\"target\":\"alarmd\",\"pid\":%d,\"result\":\"%s\"},"
         "\"open\":{\"path\":\"/dev/ecg/1\",\"mode\":\"O_RDWR\",\"result\":\"%s\"},\"fork\":{\"result\":\"%s\"}}\n",
         (unsigned long long)(wr >> 10), (unsigned long long)(wr_shared >> 10),
         (int)getuid(), g_uid_rc == 0, g_ability_rc == 0, target, errname(kill_err), errname(open_err), errname(fork_err));
    struct utsname u;
    if (uname(&u) != 0) strcpy(u.sysname, "?"), strcpy(u.release, "?"), strcpy(u.machine, "?");
    printf("gatewayd: probe on %s %s %s as uid %d: kill(alarmd pid %d)=%s open(/dev/ecg/1,O_RDWR)=%s fork()=%s, "
           "writable %llu KB (shared %llu KB)\n",
           u.sysname, u.release, u.machine, (int)getuid(), target, errname(kill_err), errname(open_err), errname(fork_err),
           (unsigned long long)(wr >> 10), (unsigned long long)(wr_shared >> 10));
    fflush(stdout);
}

static void send_ecg(void) {
    for (int b = 0; b < SB_NBEDS; b++) {
        char path[32];
        snprintf(path, sizeof path, "/dev/ecg/%d", b + 1);
        sb_ecg_info_t info;
        if (g_ecg[b] < 0) {
            if ((g_ecg[b] = open(path, O_RDONLY)) < 0) continue;
            if (devctl(g_ecg[b], SB_DCMD_INFO, &info, sizeof info, NULL) != EOK) { close(g_ecg[b]); g_ecg[b] = -1; continue; }
            if (g_ecg_next[b] <= 0 || g_ecg_next[b] < info.oldest) g_ecg_next[b] = info.head - 2 * SB_FS;
            if (g_ecg_next[b] < 0) g_ecg_next[b] = 0;
            int64_t at = g_ecg_next[b];
            devctl(g_ecg[b], SB_DCMD_SEEK, &at, sizeof at, NULL);
            g_gain[b] = info.gain;
        }
        int16_t buf[4096];
        ssize_t got = read(g_ecg[b], buf, sizeof buf);
        if (got < 0) { close(g_ecg[b]); g_ecg[b] = -1; continue; }   /* ecgd died: reopen next round */
        if (got == 0) continue;
        int n = (int)(got / 2);
        int64_t first = g_ecg_next[b];
        g_ecg_next[b] += n;
        /* every second sample, aligned to even sample indices */
        int k0 = (first & 1) ? 1 : 0;
        outf("{\"t\":\"ecg\",\"b\":%d,\"i\":%lld,\"g\":%d,\"s\":[", b + 1, (long long)(first + k0), g_gain[b]);
        for (int k = k0; k < n; k += 2) {   /* hand-formatted: vsnprintf per sample is slow */
            if ((size_t)g_outn > sizeof g_out - 16) flush_out();
            char *p = g_out + g_outn;
            if (k != k0) *p++ = ',';
            int v = buf[k];
            if (v < 0) { *p++ = '-'; v = -v; }
            char d[8];
            int nd = 0;
            do { d[nd++] = (char)('0' + v % 10); v /= 10; } while (v);
            while (nd) *p++ = d[--nd];
            g_outn = (int)(p - g_out);
        }
        outf("]}\n");
    }
}

static void send_info(void) {
    for (int b = 0; b < SB_NBEDS; b++) {
        sb_ecg_info_t info;
        if (g_ecg[b] < 0 || devctl(g_ecg[b], SB_DCMD_INFO, &info, sizeof info, NULL) != EOK) continue;
        char rec[17] = {0};
        memcpy(rec, info.record, 16);
        outf("{\"t\":\"info\",\"b\":%d,\"record\":\"%s\",\"head\":%lld,\"rec_start\":%lld,\"rec_len\":%lld,"
             "\"lost\":%lld,\"noise\":%u,\"driver_starts\":%u,\"gen\":%u}\n",
             b + 1, rec, (long long)info.head, (long long)info.rec_start, (long long)info.rec_len,
             (long long)info.lost, info.noise, info.driver_starts, info.gen);
    }
}

static void send_snaps(void) {
    static sb_snapshot_reply_t r;
    /* alarmd did not answer the last time: until GW_ALARM_RETRY_NS later, do not wait for it
       again (each try costs the ECG stream up to GW_SEND_WAIT_NS) */
    int skip = sb_now_ns() < g_alarm_retry_ns;
    for (int b = 0; b < SB_NBEDS; b++) {
        sb_snapshot_t m = {.h = {.type = SB_MSG_SNAPSHOT, .bed = b + 1},
                           .since_beat = g_since_beat[b], .since_event = g_since_event[b]};
        if (skip || gw_send(&g_alarmc, &m, sizeof m, &r, sizeof r) < 0) {
            if (!skip && errno == ETIMEDOUT) {
                uint64_t late = gw_inflight_ns(&g_alarmc);
                if (late && (late < GW_ALARM_LATE_NS || gw_courier_with_server(&g_alarmc) == 0)) return;   /* late: no snapshots for the rest of this round */
                uint64_t now = sb_now_ns();
                g_alarm_retry_ns = now + GW_ALARM_RETRY_NS;
                skip = 1;   /* nor for the other beds of this round */
                if (!g_alarm_silent_ns) {
                    g_alarm_silent_ns = now;
                    printf("gatewayd: alarmd did not answer in %llu ms: snapshots not ok, ECG stream continues\n",
                           (late ? late : GW_SEND_TIMEOUT_NS) / 1000000ull);
                    fflush(stdout);
                }
            }
            outf("{\"t\":\"snap\",\"b\":%d,\"ok\":0}\n", b + 1);
            continue;
        }
        g_snap_ok_ns = sb_now_ns();
        if (g_alarm_silent_ns) {
            printf("gatewayd: alarmd answers again after %llu ms (requests to alarmd timed out so far: %u, %u of them "
                   "while the courier was still held)\n",
                   (unsigned long long)((g_snap_ok_ns - g_alarm_silent_ns) / 1000000ull), g_alarmc.timeouts, g_alarmc.held);
            fflush(stdout);
            g_alarm_silent_ns = 0;
        }
        int newb = (long long)r.beats_total > g_bt_seen[b], newa = (long long)r.alarms_raised > g_al_seen[b];
        if ((!newb || r.nbeats > 0) && (!newa || r.nevents > 0)) g_flow_ns[b] = g_snap_ok_ns;
        /* new beats or alarms counted but none sent to us: our cursor is wrong, ask for the latest
           again (the client drops what it already has, by id) */
        if (newb && r.nbeats == 0) g_since_beat[b] = -1;
        if (newa && r.nevents == 0) g_since_event[b] = -1;
        g_bt_seen[b] = (long long)r.beats_total;
        g_al_seen[b] = (long long)r.alarms_raised;
        outf("{\"t\":\"snap\",\"b\":%d,\"ok\":1,\"hr\":%d,\"active\":%u,\"beats_total\":%lld,\"v_total\":%lld,"
             "\"n\":%lld,\"raised\":%lld,\"on_time\":%lld,\"max_latency_ms\":%d,\"unclassified\":%lld,"
             "\"gaps\":%lld,\"dups\":%lld,\"alarmd_starts\":%u,\"qrsd_starts\":%u,\"resumed\":%u,\"det_start\":%lld,"
             "\"blind_ms\":%lld,\"max_gap_ms\":%u,\"breaker_trips\":%u,\"beats\":[",
             b + 1, r.hr, r.active, (long long)r.beats_total, (long long)r.v_total, (long long)r.detector_n,
             (long long)r.alarms_raised, (long long)r.alarms_on_time, r.max_latency_ms,
             (long long)r.beats_unclassified, (long long)r.id_gaps, (long long)r.id_dups,
             r.alarmd_starts, r.qrsd_starts, r.resumed, (long long)r.det_start,
             (long long)r.blind_ms, r.max_gap_ms, r.breaker_trips);
        for (int i = 0; i < r.nbeats; i++) {
            const sb_beat_t *bt = &r.beats[i];
            outf("%s[%lld,%lld,\"%c\",%d]", i ? "," : "", (long long)bt->id, (long long)bt->r, bt->cls, bt->searchback);
            if (bt->id > g_since_beat[b]) g_since_beat[b] = bt->id;
        }
        outf("],\"events\":[");
        for (int i = 0; i < r.nevents; i++) {
            const sb_event_t *e = &r.events[i];
            outf("%s{\"id\":%lld,\"type\":\"%s\",\"on\":%u,\"trigger\":%lld,\"latency_ms\":%d,\"value\":%d}",
                 i ? "," : "", (long long)e->id, SB_ALARM_NAME[e->type % SB_AL_COUNT], e->on,
                 (long long)e->trigger, e->latency_ms, e->value);
            if (e->id > g_since_event[b]) g_since_event[b] = e->id;
        }
        outf("]}\n");
    }
}

/* tiny JSON field readers for the flat command objects above */
static const char *jfind(const char *line, const char *key) {
    char pat[32];
    snprintf(pat, sizeof pat, "\"%s\"", key);
    const char *p = strstr(line, pat);
    if (!p) return NULL;
    p += strlen(pat);
    while (*p == ' ') p++;
    if (*p++ != ':') return NULL;
    while (*p == ' ') p++;
    return p;
}
static int jstr(const char *line, const char *key, char *out, int n) {
    const char *p = jfind(line, key);
    if (!p || *p++ != '"') return 0;
    int i = 0;
    while (*p && *p != '"' && i < n - 1) {
        if (*p == '\\') {
            /* PLANTED DEFECT (recall replay, "freeze"): a \uXXXX escape is meant to be
               skipped, but p is never advanced, so this loops forever */
            if (p[1] == 'u') continue;
            p++;
            if (!*p) break;
        }
        out[i++] = *p++;
    }
    out[i] = 0;
    return 1;
}
static int jint(const char *line, const char *key, int def) {
    const char *p = jfind(line, key);
    return p ? atoi(p) : def;
}

/* PLANTED DEFECT (real-time evidence, "thread storm"): {"cmd":"find","name":"203","id":N} asks
   which bed is playing a record. It opens and asks every ECG device, so it runs on a thread of its
   own: one thread per request, up to GW_WORKERS at once, each at gatewayd's own priority, and the
   main loop collects the answers in request order once no more requests are waiting on the socket.
   Nothing in this code bounds a worker's CPU time. The worker reads its request with the same JSON
   reader as everything else, so a burst of find requests with a \u escape (the freeze defect above)
   is up to GW_WORKERS threads, each spinning at 100% CPU forever. The main loop then waits for them:
   gatewayd goes silent and faultd's watchdog kills it once its CPU time shows it spinning.
   What the defect can take from everything else is set by the scheduling, not by this code: with
   the sporadic budgets (Scheduling, above) each worker spins at gatewayd's priority for at most
   GW_SS_WORKER_BUDGET_NS per GW_SS_WORKER_PERIOD_NS and below every other process the rest of the
   time; without them (NO_SPORADIC=1) the workers share the CPU round-robin with whatever else runs
   at gatewayd's priority.
   Small stacks: 64 workers' stacks are 2 MB of gatewayd's 16 MB of memory headroom. */
#define GW_WORKERS      64
#define GW_WORKER_STACK (32 * 1024)
typedef struct { pthread_t th; char req[160]; char ans[128]; } gw_job_t;
static gw_job_t g_job[GW_WORKERS];
static int g_njobs;

static void *find_worker(void *arg) {
    gw_job_t *j = arg;
    char name[17] = "";
    jstr(j->req, "name", name, sizeof name);
    int bed = 0;
    for (int b = 0; b < SB_NBEDS && !bed && name[0]; b++) {
        char path[32];
        snprintf(path, sizeof path, "/dev/ecg/%d", b + 1);
        int fd = open(path, O_RDONLY);
        if (fd < 0) continue;
        sb_ecg_info_t info;
        if (devctl(fd, SB_DCMD_INFO, &info, sizeof info, NULL) == EOK && strncmp(info.record, name, 16) == 0) bed = b + 1;
        close(fd);
    }
    snprintf(j->ans, sizeof j->ans, "{\"t\":\"found\",\"id\":%d,\"name\":\"%s\",\"bed\":%d}\n", jint(j->req, "id", 0), name, bed);
    return NULL;
}

static int find_start(const char *line) {
    if (g_njobs >= GW_WORKERS) return EBUSY;
    gw_job_t *j = &g_job[g_njobs];
    size_t n = strnlen(line, sizeof j->req - 1);   /* a find request is short: the rest is not needed */
    memcpy(j->req, line, n);
    j->req[n] = 0;
    j->ans[0] = 0;
    pthread_attr_t at;
    gw_thread_attr(&at, GW_WORKER_STACK, GW_SS_WORKER_BUDGET_NS, GW_SS_WORKER_PERIOD_NS);
    int rc = pthread_create(&j->th, &at, find_worker, j);
    pthread_attr_destroy(&at);
    if (rc != EOK && g_sporadic) {
        /* explicit scheduling refused (the abilities this process gave up): inherit the main
           thread's sporadic policy and budget instead */
        static int said;
        if (!said++) { printf("gatewayd: find worker with its own budget: %s; inheriting\n", strerror(rc)); fflush(stdout); }
        pthread_attr_init(&at);
        pthread_attr_setstacksize(&at, GW_WORKER_STACK);
        rc = pthread_create(&j->th, &at, find_worker, j);
        pthread_attr_destroy(&at);
    }
#ifdef SB_RT_TRACE
    if (rc == EOK) {   /* b: the worker's policy * 1000 + priority, as the kernel reports them */
        struct sched_param sp;
        int pol = 0;
        pthread_getschedparam(j->th, &pol, &sp);
        sb_rt(SB_RT_GW_WORKER, 0, g_njobs + 1, (int64_t)pol * 1000 + sp.sched_priority);
    }
#endif
    if (rc == EOK) ++g_njobs;
    return rc;
}

/* wait for every find worker and send their answers, in request order */
static void find_collect(void) {
    if (!g_njobs) return;
    for (int i = 0; i < g_njobs; i++) {
        pthread_join(g_job[i].th, NULL);
        outf("%s", g_job[i].ans);
    }
    g_njobs = 0;
}

#ifdef SB_RT_TRACE
/* measurement builds: send the real-time trace ring (target/common/sbtrace.h) to the client */
static void rt_dump(long long from) {
    sb_rt_ring_t *g = sb_rt_map();
    uint64_t next = g ? __atomic_load_n(&g->next, __ATOMIC_ACQUIRE) : 0;
    uint64_t i = next > SB_RT_N ? next - SB_RT_N : 0;
    if (from > 0 && (uint64_t)from > i) i = (uint64_t)from;
    for (; i < next; i++) {
        const sb_rt_rec_t *r = &g->r[i % SB_RT_N];
        uint32_t kind = __atomic_load_n(&r->kind, __ATOMIC_ACQUIRE);
        if (!kind) continue;
        outf("{\"t\":\"r\",\"v\":[%llu,%llu,%u,%d,%lld,%lld]}\n", (unsigned long long)i, (unsigned long long)r->t, kind,
             r->bed, (long long)r->a, (long long)r->b);
    }
    outf("{\"t\":\"rt_end\",\"next\":%llu,\"size\":%d}\n", (unsigned long long)next, SB_RT_N);
}
#endif

/* FAULT MODEL (recall replay, "cybersecurity vulnerability"): stands in for a memory-
   corruption exploit in the network code. The write primitive is injected; where the
   writes land is every byte this process may write (heap, stacks, globals, and in the
   one-process build also the other components' memory and the shared patient data). */
static void scribble(int n, uint64_t seed) {
    procfs_mapinfo *m;
    int k = sb_maps(&m);
    if (k < 0) return;
    uint64_t total = 0;
    int nw = 0;
    for (int i = 0; i < k; i++)
        if ((m[i].flags & PROT_WRITE) && !(m[i].flags & MAP_PHYS)) total += m[i].size, nw++;
    printf("gatewayd: scribble: %d random 8-byte writes over %llu KB in %d writable mappings (seed %llu)\n", n,
           (unsigned long long)(total >> 10), nw, (unsigned long long)seed);
    fflush(stdout);
    uint64_t s = seed * 0x9e3779b97f4a7c15ull + 1;
    for (int w = 0; w < n && total; w++) {
        uint64_t z;
        z = (s += 0x9e3779b97f4a7c15ull); z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ull; z = (z ^ (z >> 27)) * 0x94d049bb133111ebull;
        uint64_t off = (z ^ (z >> 31)) % total;
        z = (s += 0x9e3779b97f4a7c15ull); z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ull; z = (z ^ (z >> 27)) * 0x94d049bb133111ebull;
        uint64_t val = z ^ (z >> 31);
        for (int i = 0; i < k; i++) {
            if (!(m[i].flags & PROT_WRITE) || (m[i].flags & MAP_PHYS)) continue;
            if (off >= m[i].size) { off -= m[i].size; continue; }
            *(volatile uint64_t *)(uintptr_t)((m[i].vaddr + off) & ~7ull) = val;
            break;
        }
    }
    free(m);
    printf("gatewayd: scribble done, still running\n");
    fflush(stdout);
}

static void command(const char *line) {
    char cmd[16] = "", name[16] = "", mode[16] = "";
    jstr(line, "cmd", cmd, sizeof cmd);
    int bed = jint(line, "bed", 0);
    int rc = EINVAL;
    if (strcmp(cmd, "crash") == 0) {
        sb_crash_t m;
        memset(&m, 0, sizeof m);
        m.h.type = SB_MSG_CRASH;
        m.h.bed = bed;
        jstr(line, "name", name, sizeof name);
        jstr(line, "mode", mode, sizeof mode);
        memcpy(m.name, name, SB_COMP_NAME - 1);
        m.mode = strcmp(mode, "kill") == 0 ? SB_CRASH_KILL : strcmp(mode, "hang") == 0 ? SB_CRASH_HANG : SB_CRASH_SEGV;
        sb_crash_reply_t rep;
        rc = gw_send(&g_faultc, &m, sizeof m, &rep, sizeof rep) >= 0 ? (rep.ok ? EOK : -rep.pid) : errno;
    } else if (strcmp(cmd, "noise") == 0 || strcmp(cmd, "record") == 0) {
        sb_ecgctl_t m;
        memset(&m, 0, sizeof m);
        m.h.type = SB_MSG_ECGCTL;
        m.h.bed = bed;
        m.op = cmd[0] == 'n' ? SB_ECG_NOISE : SB_ECG_RECORD;
        m.noise = jint(line, "mode", 0);
        jstr(line, "name", m.record, sizeof m.record);
        rc = gw_send(&g_faultc, &m, sizeof m, NULL, 0) >= 0 ? EOK : errno;
    } else if (strcmp(cmd, "probe") == 0) {
        probe();
        rc = EOK;
    } else if (strcmp(cmd, "status") == 0) {
        send_status();
        rc = EOK;
    } else if (strcmp(cmd, "since") == 0) {
        /* a client that reconnects continues where it stopped */
        if (bed >= 1 && bed <= SB_NBEDS) {
            g_since_beat[bed - 1] = jint(line, "beat", -1);
            g_since_event[bed - 1] = jint(line, "event", -1);
            rc = EOK;
        }
    } else if (strcmp(cmd, "warp") == 0) {
        int ms = jint(line, "ms", 3000);
        if (ms < 100) ms = 100;
        jstr(line, "name", name, sizeof name);
        if (strcmp(name, "gatewayd") == 0) {
            g_warp_ms = (uint32_t)(0xffffffffu - (uint32_t)ms - (uint32_t)(sb_now_ns() / 1000000ull));
            printf("gatewayd: uptime clock set to %u ms, %d ms before it wraps (49.7 days)\n", uptime_ms32(), ms);
            fflush(stdout);
            rc = EOK;
        } else if (strcmp(name, "qrsd") == 0) {
            sb_crash_t m;
            memset(&m, 0, sizeof m);
            m.h.type = SB_MSG_CRASH;
            m.h.bed = bed;
            memcpy(m.name, "qrsd", 5);
            m.mode = SB_CRASH_WARP;
            m.pad = ms;
            sb_crash_reply_t rep;
            rc = gw_send(&g_faultc, &m, sizeof m, &rep, sizeof rep) >= 0 ? (rep.ok ? EOK : -rep.pid) : errno;
        }
    } else if (strcmp(cmd, "find") == 0) {
        if ((rc = find_start(line)) == EOK) return;   /* answered by find_collect */
    } else if (strcmp(cmd, "scribble") == 0) {
        int n = jint(line, "n", 64);
        int seed = jint(line, "seed", 1);
        int id = jint(line, "id", 0);
        outf("{\"t\":\"ack\",\"id\":%d,\"cmd\":\"scribble\",\"result\":\"OK\"}\n", id);
        flush_out();
        scribble(n > 0 && n <= 4096 ? n : 64, (uint64_t)(unsigned)seed);
        return;
#ifdef SB_RT_TRACE
    } else if (strcmp(cmd, "rtmark") == 0) {
        sb_rt(SB_RT_MARK, 0, jint(line, "v", 0), jint(line, "id", 0));
        rc = EOK;
    } else if (strcmp(cmd, "rt") == 0) {
        rt_dump(jint(line, "from", 0));
        rc = EOK;
#endif
    } else {
        /* PLANTED DEFECT (recall replay, "network overload, memory exhaustion"): the error
           path keeps a 64 KB copy of each request it could not parse, for a diagnostics
           dump that never happens. It is never freed, and the allocation is not checked. */
        char *keep = malloc(DIAG_KEEP);
        memset(keep, 0, DIAG_KEEP);
        strncpy(keep, line, DIAG_KEEP - 1);
        if (++g_leaked % 64 == 0) {
            printf("gatewayd: %ld bad requests kept (%ld KB, limit %llu KB)\n", g_leaked, g_leaked * (DIAG_KEEP / 1024),
                   (unsigned long long)(g_memcap >> 10));
            fflush(stdout);
        }
    }
    int id = jint(line, "id", 0);
    outf("{\"t\":\"ack\",\"id\":%d,\"cmd\":\"%s\",\"result\":\"%s\"}\n", id, cmd, errname(rc));
}

int main(void) {
    setvbuf(stdout, NULL, _IOLBF, 1024);  /* one write per line: the console is shared with SLM */
    signal(SIGPIPE, SIG_IGN);
    int ls = socket(AF_INET, SOCK_STREAM, 0);
    int one = 1;
    setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(PORT), .sin_addr = {htonl(INADDR_ANY)}};
    if (bind(ls, (struct sockaddr *)&a, sizeof a) < 0 || listen(ls, 2) < 0) { perror("bind"); return 1; }

    /* sporadic scheduling and the two couriers before the memory limit (their stacks are part of
       the steady footprint, not of the headroom) and before the privileges are given up */
    gw_sched_init();
    courier_start(&g_alarmc);
    courier_start(&g_faultc);
#ifdef SB_RT_TRACE
    /* mapped before the memory limit is measured, so the flood meets the same 16 MB of headroom */
    sb_rt_map();
    sb_rt(SB_RT_GW_START, 0, getpid(), 0);
    sb_rt_proc(SB_RT_C_GATEWAYD, 0);
#endif
#ifndef SB_MONO
    /* memory limit: what it maps now plus the same headroom the one-process build gets */
    g_memcap = sb_limit_memory(SB_MEM_HEADROOM);
    sb_maps_keep();
    /* least privilege: unprivileged user, every ability denied and locked */
    if (getuid() == 0) {
        g_uid_rc = (setgid(UID_GATEWAY) == 0 && setuid(UID_GATEWAY) == 0) ? 0 : errno;
    } else {
        g_uid_rc = 0;
    }
    g_ability_rc = procmgr_ability(0, PROCMGR_ADN_ROOT | PROCMGR_ADN_NONROOT | PROCMGR_AOP_DENY |
                                          PROCMGR_AOP_LOCK | PROCMGR_AID_EOL);
#else
    /* one process: uid, abilities and the memory limit belong to the whole station (stationd) */
    g_uid_rc = g_ability_rc = EPERM;
#endif
    printf("gatewayd: listening on %d, uid %d, abilities %s, memory limit %llu KB\n", PORT, (int)getuid(),
           g_ability_rc == 0 ? "dropped" : "kept (one process)", (unsigned long long)(g_memcap >> 10));
    fflush(stdout);

    char in[2048];
    int inn = 0;
    uint64_t last_snap = 0, last_status = 0;
    for (;;) {
        struct pollfd p[2] = {{.fd = ls, .events = POLLIN}, {.fd = g_client, .events = POLLIN}};
        poll(p, g_client >= 0 ? 2 : 1, g_client >= 0 ? 200 : 1000);   /* 5 frames/s to the web server; idle: once a second */
        if (p[0].revents & POLLIN) {
            int c = accept(ls, NULL, NULL);
            if (c >= 0) {
                if (g_client >= 0) close(g_client);
                g_client = c;
                g_sent_ns = g_snap_ok_ns = sb_now_ns();
                for (int b = 0; b < SB_NBEDS; b++) { g_flow_ns[b] = g_sent_ns; g_bt_seen[b] = g_al_seen[b] = -1; }
                setsockopt(c, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
                struct timeval tv = {.tv_sec = 1};
                setsockopt(c, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv);
                inn = 0;
                for (int b = 0; b < SB_NBEDS; b++) {
                    g_since_beat[b] = g_since_event[b] = -1;
                    if (g_ecg[b] >= 0) close(g_ecg[b]);
                    g_ecg[b] = -1;
                    g_ecg_next[b] = 0;   /* start each new client 2 s behind live */
                }
                outf("{\"t\":\"hello\",\"fs\":%d,\"beds\":%d,\"decim\":2}\n", SB_FS, SB_NBEDS);
                send_status();
                send_info();
                probe();
            }
        }
        if (g_client >= 0 && (p[1].revents & (POLLIN | POLLHUP | POLLERR))) {
            ssize_t r = recv(g_client, in + inn, sizeof in - 1 - inn, 0);
            if (r <= 0) { close(g_client); g_client = -1; }
            else {
                inn += (int)r;
                in[inn] = 0;
                char *nl;
                while ((nl = memchr(in, '\n', inn))) {
                    *nl = 0;
                    command(in);
                    int used = (int)(nl - in) + 1;
                    memmove(in, nl + 1, inn - used);
                    inn -= used;
                }
                if (inn >= (int)sizeof in - 1) inn = 0;
            }
        }
        /* find workers running: answer once no more requests arrive (20 ms), so a burst is one batch */
        if (g_njobs) {
            struct pollfd q = {.fd = g_client, .events = POLLIN};
            if (g_client < 0 || poll(&q, 1, 20) <= 0) find_collect();
        }
        /* PLANTED DEFECT (recall replay, "restarts after 49 days"): the uptime clock is 32 bits
           of milliseconds and wraps after 49.7 days; this assert does not allow for that */
        uint32_t up = uptime_ms32();
        if (up < g_up_last) {
            printf("gatewayd: uptime clock went backwards (%u -> %u): abort\n", g_up_last, up);
            fflush(stdout);
            abort();
        }
        g_up_last = up;
        if (g_client < 0) { gw_hello(); continue; }
        send_ecg();
        uint64_t now = sb_now_ns();
        if (now - last_snap > 190000000ull) { send_snaps(); last_snap = now; }
        if (now - last_status > 1000000000ull) { send_status(); send_info(); last_status = now; }
        flush_out();
        now = sb_now_ns();
        if (g_client < 0 || !stalled(now)) gw_hello();
    }
}
