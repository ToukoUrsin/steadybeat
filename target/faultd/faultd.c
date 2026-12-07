/*
 * faultd: component registry and fault injector.
 *
 * Every Steadybeat process says hello once a second (a heartbeat pulse after the first
 * hello, steadybeat.h SB_PULSE_HELLO); faultd notices when a component comes back with a
 * new pid (it was restarted by SLM), and its watchdog notices when one goes silent. It is also the one
 * place that may signal other processes: gatewayd asks it to crash a component
 * (SIGSEGV, SIGKILL, or a hang via SIGUSR1) and alarmd's watchdog asks it to kill a
 * hung detector. Requests to change a bed's ECG source also go through faultd,
 * because gatewayd itself may not open /dev/ecg for writing.
 */
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>
#include <sys/procfs.h>
#include <sys/states.h>
#include <time.h>

#include "sbtrace.h"
#include "steadybeat.h"

static sb_comp_t g_comp[SB_MAX_COMPS];
static int g_ncomp;
static int g_alarm = -1;   /* used only from warp worker threads, one at a time */
static pthread_mutex_t g_alarm_mu = PTHREAD_MUTEX_INITIALIZER;

static sb_comp_t *find(const char *name, int bed, int create) {
    for (int i = 0; i < g_ncomp; i++)
        if (g_comp[i].bed == bed && strncmp(g_comp[i].name, name, SB_COMP_NAME) == 0) return &g_comp[i];
    if (!create || g_ncomp == SB_MAX_COMPS) return NULL;
    sb_comp_t *c = &g_comp[g_ncomp++];
    memset(c, 0, sizeof *c);
    strncpy(c->name, name, SB_COMP_NAME - 1);
    c->bed = bed;
    return c;
}

static void hello(const char *name, int bed, int pid) {
    sb_comp_t *c = find(name, bed, 1);
    if (!c) return;
    uint64_t now = sb_now_ns();
    if (c->pid != pid) {
        c->pid = pid;
        c->starts++;
        c->last_start_ns = now;
    }
    c->last_seen_ns = now;
}

/* a heartbeat pulse (steadybeat.h, SB_PULSE_HELLO): which component and bed in its value, the
   sender's pid from the kernel. It refreshes a component registered with that pid, or registers
   one we do not know (we were restarted; gatewayd may reach us first with a pulse). A pulse from
   another pid than the registered one is dropped: a process's first hello is always a message,
   so that is a pulse its dead predecessor queued before the restart, or a process speaking for
   another. A pulse whose sender is already gone has no client information left and is dropped. */
static void hello_pulse(const struct _pulse *p) {
    int v = p->value.sival_int, idx = v / 256, bed = v % 256;
    if (idx < 0 || idx >= SB_HELLO_NNAMES || bed > SB_NBEDS) return;
    struct _client_info ci;
    if (ConnectClientInfo(p->scoid, &ci, 0) == -1) {
        static int told;
        if (!told++) printf("faultd: heartbeat from %s%.0d: no client info for scoid %d (%s), dropped\n",
                            SB_HELLO_NAMES[idx], bed, p->scoid, strerror(errno)), fflush(stdout);
        return;
    }
    sb_comp_t *c = find(SB_HELLO_NAMES[idx], bed, 0);
    if (c && c->pid > 0 && c->pid != ci.pid) return;
    hello(SB_HELLO_NAMES[idx], bed, ci.pid);
}

/* Is pid making progress, as far as the kernel can tell? A detector that is silent but
   ready to run is only waiting for CPU, and one blocked on a message is waiting for a
   server (ecgd or alarmd being restarted). Silent and blocked on anything else (paused,
   a deadlocked mutex) is hung. -1 when the kernel cannot tell us. */
static const char *state_name(int s) {
    switch (s) {
    case STATE_RUNNING: return "RUNNING"; case STATE_READY: return "READY"; case STATE_STOPPED: return "STOPPED";
    case STATE_SEND: return "SEND"; case STATE_RECEIVE: return "RECEIVE"; case STATE_REPLY: return "REPLY";
    case STATE_SIGSUSPEND: return "SIGSUSPEND"; case STATE_SIGWAITINFO: return "SIGWAITINFO";
    case STATE_NANOSLEEP: return "NANOSLEEP"; case STATE_MUTEX: return "MUTEX"; case STATE_CONDVAR: return "CONDVAR";
    case STATE_JOIN: return "JOIN"; case STATE_INTR: return "INTR"; case STATE_SEM: return "SEM";
    default: return "OTHER";
    }
}
static char g_states[96];   /* thread states read by the last runnable() call, for the console */
static uint64_t g_cpu_ns;   /* CPU time of all its threads, read by the last runnable() call */
static int runnable(pid_t pid) {
    char path[32];
    snprintf(path, sizeof path, "/proc/%d/as", pid);
    int fd = open(path, O_RDONLY);
    if (fd < 0) return -1;
    int any = 0, seen = 0;
    g_states[0] = 0;
    g_cpu_ns = 0;
    for (int tid = 1;; tid++) {
        procfs_status s;
        memset(&s, 0, sizeof s);
        s.tid = tid;
        if (devctl(fd, DCMD_PROC_TIDSTATUS, &s, sizeof s, NULL) != EOK || s.tid < tid) break;
        tid = s.tid;   /* the kernel returns the next existing thread */
        seen = 1;
        g_cpu_ns += s.sutime;
        size_t l = strlen(g_states);
        if (l < sizeof g_states - 24) snprintf(g_states + l, sizeof g_states - l, "%sthread %d %s", l ? ", " : "", tid, state_name(s.state));
        /* runnable, or waiting for another process to answer (a restarting driver) */
        if (s.state == STATE_READY || s.state == STATE_RUNNING || s.state == STATE_SEND || s.state == STATE_REPLY) any = 1;
    }
    close(fd);
    return seen ? any : -1;
}

static int crash(const sb_crash_t *m, int *pid_out) {
    char name[SB_COMP_NAME + 1] = {0};
    memcpy(name, m->name, SB_COMP_NAME);
    static const char *allowed[] = {"ecgd", "qrsd", "beatnet", "alarmd"};
    int ok = 0;
    for (unsigned i = 0; i < sizeof allowed / sizeof *allowed; i++) ok |= strcmp(name, allowed[i]) == 0;
    if (!ok) return EPERM;
    if (m->mode == SB_CRASH_HANG && strcmp(name, "qrsd") != 0 && strcmp(name, "alarmd") != 0) return EINVAL;
    sb_comp_t *c = find(name, m->h.bed, 0);
    if (!c || c->pid <= 0) return ESRCH;
    /* the watchdog fires on silence; a detector that crashed is silent too, and is
       already being restarted by SLM: nothing to kill */
    if (kill(c->pid, 0) < 0 && errno == ESRCH) {
        if (m->mode != SB_CRASH_WATCHDOG) {
            printf("faultd: %s%.0d pid %d is already gone, SLM is restarting it\n", name, m->h.bed, c->pid);
            fflush(stdout);
        }
        return ESRCH;
    }
    int run = m->mode == SB_CRASH_WATCHDOG ? runnable(c->pid) : -1;
    if (m->mode == SB_CRASH_WATCHDOG && m->pad < 10000 && run == 1) {
        /* late only because the CPU is busy: killing it would add restart work. After
           10 s of silence it is killed anyway (a detector spinning in a loop is runnable too) */
        printf("faultd: watchdog spares %s%d pid %d: silent %d ms but not stuck (kernel: %s)\n", name,
               m->h.bed, c->pid, m->pad, g_states);
        fflush(stdout);
        return EAGAIN;
    }
    int sig = m->mode == SB_CRASH_SEGV ? SIGSEGV : m->mode == SB_CRASH_HANG ? SIGUSR1 : SIGKILL;
    /* log before the signal: SLM reports the death on the same console, and a line written
       after the kill can be split by SLM's line when the serial output buffer is busy */
    if (m->mode == SB_CRASH_WATCHDOG && run >= 0)
        printf("faultd: watchdog %s%d pid %d, kernel: %s\n", name, m->h.bed, c->pid, g_states);
    else
        printf("faultd: %s %s%.0d pid %d\n", SB_CRASH_NAME[m->mode < 5 ? m->mode : 0], name, m->h.bed, c->pid);
    fflush(stdout);
    if (kill(c->pid, sig) < 0) {
        int e = errno;   /* ESRCH: it died between the check above and now */
        if (e != ESRCH) printf("faultd: kill failed: %s\n", strerror(e)), fflush(stdout);
        return e;
    }
    if (m->mode == SB_CRASH_WATCHDOG) c->watchdog++;
    else c->crashes++;
    c->last_crash_ns = sb_now_ns();
    *pid_out = c->pid;
    return EOK;
}

/* faultd's own watchdog, for the two servers everything else waits on and for the network
   process. alarmd watches the detectors; faultd watches alarmd, ecgd and gatewayd through
   their once-a-second hello (a heartbeat pulse: none of them ever waits for us, steadybeat.h).
   It runs on our 500 ms timer pulse at SB_FAULTD_TICK_PRIO (15): above gatewayd, so a spinning
   gatewayd cannot hold it off, and below the pipeline (steadybeat.h). Same rule as for a
   detector: silent and not runnable is hung; runnable is spared for up to 10 s, unless the kernel's count of its CPU time shows it used
   more than a quarter of the silent time: then it is spinning in a loop, not waiting for the
   CPU or for another process, and it is killed after 2 s of silence. */
#define SERVER_SILENT_NS 3000000000ull   /* silent and not runnable: stuck */
#define SPIN_SILENT_NS   2000000000ull   /* silent and spinning (CPU time shows it) */
#define SPIN_WINDOW_NS   1000000000ull   /* CPU time counted over at least this long before calling it spinning */
static void watch_servers(void) {
    static const char *watched[] = {"alarmd", "ecgd", "gatewayd"};
    static pid_t handled[3], marked[3];
    static uint64_t mark_ns[3], mark_cpu[3];
    uint64_t now = sb_now_ns();
    for (int i = 0; i < 3; i++) {
        sb_comp_t *c = find(watched[i], 0, 0);
        if (!c || c->pid <= 0 || c->pid == handled[i]) continue;
        uint64_t silent = now - c->last_seen_ns;
        if (silent < 1000000000ull) { marked[i] = 0; continue; }
        if (marked[i] != c->pid) {                       /* silence began: note its CPU time */
            if (runnable(c->pid) < 0) continue;
            marked[i] = c->pid; mark_ns[i] = now; mark_cpu[i] = g_cpu_ns;
            continue;
        }
        if (silent < SPIN_SILENT_NS) continue;
        if (kill(c->pid, 0) < 0) continue;              /* already dead: SLM is restarting it */
        int run = runnable(c->pid);
        uint64_t used = run >= 0 && g_cpu_ns > mark_cpu[i] ? g_cpu_ns - mark_cpu[i] : 0, span = now - mark_ns[i];
        int spinning = run == 1 && span >= SPIN_WINDOW_NS && used * 4 > span;
        if (run == 1 && span < SPIN_WINDOW_NS) continue;   /* faultd noticed the silence late: count CPU time for a full second first */
        if (!spinning && silent < SERVER_SILENT_NS) continue;
        if (run == 1 && !spinning && silent < 10000000000ull) continue;
        printf("faultd: watchdog %s pid %d silent %d ms, kernel: %s, CPU %d of the last %d ms%s\n", watched[i], c->pid,
               (int)(silent / 1000000ull), run >= 0 ? g_states : "unknown", (int)(used / 1000000ull), (int)(span / 1000000ull),
               spinning ? ": spinning" : run == 1 ? ": silent 10 s" : ": stuck");
        fflush(stdout);
        handled[i] = c->pid;
        sb_rt(SB_RT_WD_KILL, i, c->pid, (int64_t)(silent / 1000000ull));
        if (kill(c->pid, SIGKILL) == 0) { c->watchdog++; c->last_crash_ns = now; }
    }
}

static int ecgctl(const sb_ecgctl_t *m) {
    if (m->h.bed < 1 || m->h.bed > SB_NBEDS) return EINVAL;
    char path[32];
    snprintf(path, sizeof path, "/dev/ecg/%d", m->h.bed);
    int fd = open(path, O_RDWR);
    if (fd < 0) {
        int e = errno;
        printf("faultd: open %s for writing failed: %s\n", path, strerror(e));
        return e;
    }
    int rc;
    if (m->op == SB_ECG_NOISE) {
        uint32_t v = m->noise;
        rc = devctl(fd, SB_DCMD_NOISE, &v, sizeof v, NULL);
    } else {
        char rec[16];
        memcpy(rec, m->record, 16);
        rc = devctl(fd, SB_DCMD_SET_RECORD, rec, sizeof rec, NULL);
    }
    close(fd);
    if (rc != EOK) printf("faultd: devctl on %s failed: %s\n", path, strerror(rc));
    return rc;
}

/* recall replay: ask alarmd to advance a bed's detector clock to warp_ms before its 32-bit
   wrap. On a worker thread: alarmd's first hello (on start, and after we restart) is a message
   to us, so a send from this thread could leave each blocked on the other. */
typedef struct { int rcvid; sb_warp_t m; } warpjob_t;
static void *warp_worker(void *arg) {
    warpjob_t *j = arg;
    pthread_mutex_lock(&g_alarm_mu);
    int rc = sb_send(SB_NAME_ALARM, &g_alarm, &j->m, sizeof j->m, NULL, 0) >= 0 ? EOK : errno;
    pthread_mutex_unlock(&g_alarm_mu);
    sb_crash_reply_t rep = {.ok = rc == EOK, .pid = rc == EOK ? 0 : -rc};
    MsgReply(j->rcvid, EOK, &rep, sizeof rep);
    free(j);
    return NULL;
}

static void spawn(void *(*fn)(void *), void *job, int rcvid) {
    pthread_attr_t pa;
    pthread_attr_init(&pa);
    pthread_attr_setdetachstate(&pa, PTHREAD_CREATE_DETACHED);
    if (!job || pthread_create(NULL, &pa, fn, job) != EOK) {
        free(job);
        MsgError(rcvid, EAGAIN);
    }
    pthread_attr_destroy(&pa);
}

typedef struct { int rcvid; sb_ecgctl_t m; } ecgjob_t;
static void *ecgctl_worker(void *arg) {
    ecgjob_t *j = arg;
    int rc = ecgctl(&j->m);
    if (rc == EOK) MsgReply(j->rcvid, EOK, NULL, 0);
    else MsgError(j->rcvid, rc);
    free(j);
    return NULL;
}

int main(void) {
    setvbuf(stdout, NULL, _IOLBF, 1024);  /* one write per line: the console is shared with SLM */
    name_attach_t *att = name_attach(NULL, SB_NAME_FAULT, 0);
    if (!att) { perror("name_attach"); return 1; }
    signal(SIGPIPE, SIG_IGN);
    hello("faultd", 0, getpid());
    sb_rt_proc(SB_RT_C_FAULTD, 0);
    int self = ConnectAttach(0, 0, att->chid, _NTO_SIDE_CHANNEL, 0);
    struct sigevent ev;
    /* the watchdog's tick at a fixed priority, below the heartbeat pulses (steadybeat.h,
       SB_FAULTD_TICK_PRIO): not SIGEV_PULSE_PRIO_INHERIT, which ran the check at whatever
       priority this thread last inherited from a client (10 to 30) */
    SIGEV_PULSE_INIT(&ev, self, SB_FAULTD_TICK_PRIO, _PULSE_CODE_MINAVAIL, 0);
    timer_t tid;
    timer_create(CLOCK_MONOTONIC, &ev, &tid);
    struct itimerspec its = {.it_value = {0, 500000000}, .it_interval = {0, 500000000}};
    timer_settime(tid, 0, &its, NULL);
    printf("faultd: serving %s\n", SB_NAME_FAULT);
    fflush(stdout);
    union {
        struct _pulse pulse;
        sb_hdr_t h;
        struct _io_connect connect;
        sb_hello_t hello;
        sb_crash_t crash;
        sb_ecgctl_t ecgctl;
    } msg;
    static sb_status_reply_t st;
    for (;;) {
        struct _msg_info info;
        rcvid_t rcvid = MsgReceive(att->chid, &msg, sizeof msg, &info);
        if (rcvid == -1) continue;
        if (rcvid == 0) {
            if (msg.pulse.code == _PULSE_CODE_DISCONNECT) ConnectDetach(msg.pulse.scoid);
            else if (msg.pulse.code == SB_PULSE_HELLO) hello_pulse(&msg.pulse);
            else if (msg.pulse.code == _PULSE_CODE_MINAVAIL) watch_servers();
            continue;
        }
        switch (msg.h.type) {
        case _IO_CONNECT:
            MsgReply(rcvid, EOK, NULL, 0);
            break;
        case SB_MSG_HELLO: {
            char name[SB_COMP_NAME + 1] = {0};
            memcpy(name, msg.hello.name, SB_COMP_NAME);
            hello(name, msg.h.bed, info.pid);   /* the kernel's pid for the sender, as for a pulse */
            MsgReply(rcvid, EOK, NULL, 0);
            break;
        }
        case SB_MSG_CRASH: {
            if (msg.crash.mode == SB_CRASH_WARP) {
                if (strncmp(msg.crash.name, "qrsd", SB_COMP_NAME) != 0 || msg.crash.h.bed < 1 || msg.crash.h.bed > SB_NBEDS) {
                    sb_crash_reply_t rep = {.ok = 0, .pid = -EINVAL};
                    MsgReply(rcvid, EOK, &rep, sizeof rep);
                    break;
                }
                warpjob_t *j = malloc(sizeof *j);
                if (j) {
                    memset(j, 0, sizeof *j);
                    j->rcvid = rcvid;
                    j->m.h.type = SB_MSG_WARP;
                    j->m.h.bed = msg.crash.h.bed;
                    j->m.warp_ms = msg.crash.pad > 0 ? (uint32_t)msg.crash.pad : 3000;
                    printf("faultd: warp qrsd%d monitoring clock to %u ms before it wraps\n", msg.crash.h.bed, j->m.warp_ms);
                    fflush(stdout);
                }
                spawn(warp_worker, j, rcvid);
                break;
            }
            sb_crash_reply_t rep = {0};
            int rc = crash(&msg.crash, &rep.pid);
            /* errors travel in the reply: an MsgError(ESRCH) would look to the client
               like faultd itself had died, and it would send the request again */
            rep.ok = rc == EOK;
            if (rc != EOK) rep.pid = -rc;
            MsgReply(rcvid, EOK, &rep, sizeof rep);
            break;
        }
        case SB_MSG_STATUS:
            hello("faultd", 0, getpid());
            st.n = g_ncomp;
            st.now_ns = sb_now_ns();
            memcpy(st.comp, g_comp, sizeof g_comp);
            MsgReply(rcvid, EOK, &st, sizeof st);
            break;
        case SB_MSG_ECGCTL: {
            /* ecgctl() sends to ecgd, and ecgd's first hello is a message to us: doing it on
               this thread could leave each blocked on the other. A worker thread does it and
               replies, so this thread keeps receiving. */
            ecgjob_t *j = malloc(sizeof *j);
            if (j) { j->rcvid = rcvid; j->m = msg.ecgctl; }
            spawn(ecgctl_worker, j, rcvid);
            break;
        }
        default:
            MsgError(rcvid, ENOSYS);
        }
    }
}
