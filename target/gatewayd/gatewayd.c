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
 *   - thread storm: {"cmd":"find"} runs on a thread per request (up to 64 at once) with no
 *     bound on its CPU time, so a burst of find requests that hit the freeze defect is that
 *     many threads (up to 64) spinning at gatewayd's priority at once
 */
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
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
#include <sys/neutrino.h>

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
static int g_alarm = -1, g_fault = -1;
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
    return sb_send(SB_NAME_FAULT, &g_fault, &m, sizeof m, st, sizeof *st);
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
    for (int b = 0; b < SB_NBEDS; b++) {
        sb_snapshot_t m = {.h = {.type = SB_MSG_SNAPSHOT, .bed = b + 1},
                           .since_beat = g_since_beat[b], .since_event = g_since_event[b]};
        if (sb_send(SB_NAME_ALARM, &g_alarm, &m, sizeof m, &r, sizeof r) < 0) {
            outf("{\"t\":\"snap\",\"b\":%d,\"ok\":0}\n", b + 1);
            continue;
        }
        g_snap_ok_ns = sb_now_ns();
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
   Nothing bounds a worker's CPU time. The worker reads its request with the same JSON reader as
   everything else, so a burst of find requests with a \u escape (the freeze defect above) is up to
   GW_WORKERS threads, each spinning at 100% CPU forever. The main loop, at the same priority, gets
   the CPU only in turn with them and then waits for them: gatewayd goes silent and faultd's
   watchdog kills it once its CPU time shows it spinning.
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
    pthread_attr_init(&at);
    pthread_attr_setstacksize(&at, GW_WORKER_STACK);
    int rc = pthread_create(&j->th, &at, find_worker, j);
    pthread_attr_destroy(&at);
    if (rc == EOK) sb_rt(SB_RT_GW_WORKER, 0, ++g_njobs, 0);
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
        rc = sb_send(SB_NAME_FAULT, &g_fault, &m, sizeof m, &rep, sizeof rep) >= 0 ? (rep.ok ? EOK : -rep.pid) : errno;
    } else if (strcmp(cmd, "noise") == 0 || strcmp(cmd, "record") == 0) {
        sb_ecgctl_t m;
        memset(&m, 0, sizeof m);
        m.h.type = SB_MSG_ECGCTL;
        m.h.bed = bed;
        m.op = cmd[0] == 'n' ? SB_ECG_NOISE : SB_ECG_RECORD;
        m.noise = jint(line, "mode", 0);
        jstr(line, "name", m.record, sizeof m.record);
        rc = sb_send(SB_NAME_FAULT, &g_fault, &m, sizeof m, NULL, 0) >= 0 ? EOK : errno;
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
            rc = sb_send(SB_NAME_FAULT, &g_fault, &m, sizeof m, &rep, sizeof rep) >= 0 ? (rep.ok ? EOK : -rep.pid) : errno;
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
        if (g_client < 0) { sb_hello("gatewayd", 0); continue; }
        send_ecg();
        uint64_t now = sb_now_ns();
        if (now - last_snap > 190000000ull) { send_snaps(); last_snap = now; }
        if (now - last_status > 1000000000ull) { send_status(); send_info(); last_status = now; }
        flush_out();
        now = sb_now_ns();
        if (g_client < 0 || !stalled(now)) sb_hello("gatewayd", 0);
    }
}
