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
 */
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/procmgr.h>
#include <sys/socket.h>
#include <sys/utsname.h>
#include <sys/wait.h>
#include <unistd.h>
#include <sys/neutrino.h>

#include "steadybeat.h"

#define PORT 7070
#define UID_GATEWAY 101

static int g_client = -1;
static int g_alarm = -1, g_fault = -1;
static int g_ecg[SB_NBEDS] = {-1, -1, -1, -1};
static int g_gain[SB_NBEDS];
static int64_t g_ecg_next[SB_NBEDS];
static int64_t g_since_beat[SB_NBEDS], g_since_event[SB_NBEDS];
static char g_out[65536];
static int g_outn;
static int g_ability_rc = -1, g_uid_rc = -1;

static void flush_out(void) {
    if (g_client < 0 || g_outn == 0) { g_outn = 0; return; }
    int off = 0;
    while (off < g_outn) {
        ssize_t w = send(g_client, g_out + off, g_outn - off, 0);
        if (w <= 0) { close(g_client); g_client = -1; break; }
        off += (int)w;
    }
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
    int kill_err = target > 0 ? (kill(target, SIGKILL) == 0 ? 0 : errno) : ESRCH;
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
    outf("{\"t\":\"probe\",\"uid\":%d,\"setuid\":%d,\"abilities_dropped\":%d,"
         "\"kill\":{\"target\":\"alarmd\",\"pid\":%d,\"result\":\"%s\"},"
         "\"open\":{\"path\":\"/dev/ecg/1\",\"mode\":\"O_RDWR\",\"result\":\"%s\"},\"fork\":{\"result\":\"%s\"}}\n",
         (int)getuid(), g_uid_rc == 0, g_ability_rc == 0, target, errname(kill_err), errname(open_err), errname(fork_err));
    struct utsname u;
    if (uname(&u) != 0) strcpy(u.sysname, "?"), strcpy(u.release, "?"), strcpy(u.machine, "?");
    printf("gatewayd: probe on %s %s %s as uid %d: kill(alarmd pid %d)=%s open(/dev/ecg/1,O_RDWR)=%s fork()=%s\n",
           u.sysname, u.release, u.machine, (int)getuid(), target, errname(kill_err), errname(open_err), errname(fork_err));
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
        outf("{\"t\":\"snap\",\"b\":%d,\"ok\":1,\"hr\":%d,\"active\":%u,\"beats_total\":%lld,\"v_total\":%lld,"
             "\"n\":%lld,\"raised\":%lld,\"on_time\":%lld,\"max_latency_ms\":%d,\"unclassified\":%lld,"
             "\"gaps\":%lld,\"dups\":%lld,\"alarmd_starts\":%u,\"qrsd_starts\":%u,\"resumed\":%u,\"det_start\":%lld,\"beats\":[",
             b + 1, r.hr, r.active, (long long)r.beats_total, (long long)r.v_total, (long long)r.detector_n,
             (long long)r.alarms_raised, (long long)r.alarms_on_time, r.max_latency_ms,
             (long long)r.beats_unclassified, (long long)r.id_gaps, (long long)r.id_dups,
             r.alarmd_starts, r.qrsd_starts, r.resumed, (long long)r.det_start);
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
    while (*p && *p != '"' && i < n - 1) out[i++] = *p++;
    out[i] = 0;
    return 1;
}
static int jint(const char *line, const char *key, int def) {
    const char *p = jfind(line, key);
    return p ? atoi(p) : def;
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

    /* least privilege: unprivileged user, every ability denied and locked */
    if (getuid() == 0) {
        g_uid_rc = (setgid(UID_GATEWAY) == 0 && setuid(UID_GATEWAY) == 0) ? 0 : errno;
    } else {
        g_uid_rc = 0;
    }
    g_ability_rc = procmgr_ability(0, PROCMGR_ADN_ROOT | PROCMGR_ADN_NONROOT | PROCMGR_AOP_DENY |
                                          PROCMGR_AOP_LOCK | PROCMGR_AID_EOL);
    printf("gatewayd: listening on %d, uid %d, abilities %s\n", PORT, (int)getuid(),
           g_ability_rc == 0 ? "dropped" : strerror(g_ability_rc));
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
        if (g_client < 0) { sb_hello("gatewayd", 0); continue; }
        send_ecg();
        uint64_t now = sb_now_ns();
        if (now - last_snap > 190000000ull) { send_snaps(); last_snap = now; }
        if (now - last_status > 1000000000ull) { send_status(); send_info(); last_status = now; }
        flush_out();
        sb_hello("gatewayd", 0);
    }
}
