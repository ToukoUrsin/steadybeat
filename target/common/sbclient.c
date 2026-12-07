/* Steadybeat: message-passing client helpers with automatic reconnect. */
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>
#include <sys/procfs.h>
#include <sys/resource.h>
#include <sys/mman.h>

#include "steadybeat.h"

int sb_connect(const char *name, int *coid) {
    if (*coid >= 0) return 0;
    int c = name_open(name, 0);
    if (c < 0) return -1;
    *coid = c;
    return 0;
}

/* MsgSend with one reconnect attempt when the server has gone away (crash + restart). */
int sb_send(const char *name, int *coid, const void *msg, int len, void *reply, int rlen) {
    for (int attempt = 0; attempt < 2; attempt++) {
        if (sb_connect(name, coid) < 0) return -1;
        long rc = MsgSend(*coid, msg, len, reply, rlen);
        if (rc >= 0) return (int)rc;
        int e = errno;
        name_close(*coid);
        *coid = -1;
        if (e != EBADF && e != ESRCH && e != ENOTCONN && e != EINVAL) {
            errno = e;
            return -1;
        }
    }
    return -1;
}

/* gatewayd only (the internet-facing process must never wait long on another process):
   sb_send with a kernel timeout. TimerTimeout() arms a one-shot SIGEV_UNBLOCK timeout for the
   SEND and REPLY states of this thread's next kernel call, so it is armed right before MsgSend;
   when it fires MsgSend fails with ETIMEDOUT.
   - SEND state (the server is not receiving: a hung alarmd sits in pause() before MsgReceive)
     the kernel takes the message off the server's queue and the call fails: always works.
   - REPLY state (the server has received the message): name_attach() channels are created with
     _NTO_CHF_UNBLOCK, so the kernel only sends the server an unblock pulse and the client stays
     REPLY-blocked until the server replies; a hung server never does. The timeout cannot bound
     this phase on alarmd's or faultd's channel; gatewayd bounds it by sending from a courier
     thread it waits for no longer than the timeout (target/gatewayd/gatewayd.c, gw_send).
   On ETIMEDOUT the connection is kept (the server exists, it just does not answer), so the next
   attempt does not have to reconnect through name_open, which talks to the server too and has no
   timeout. Other errors: the same one reconnect as sb_send. */
int sb_send_timeout(const char *name, int *coid, const void *msg, int len, void *reply, int rlen, uint64_t timeout_ns) {
    for (int attempt = 0; attempt < 2; attempt++) {
        if (sb_connect(name, coid) < 0) return -1;
        struct sigevent ev;
        SIGEV_UNBLOCK_INIT(&ev);
        uint64_t t = timeout_ns;
        if (TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, &ev, &t, NULL) == -1) return -1;
        long rc = MsgSend(*coid, msg, len, reply, rlen);   /* nothing between: the next kernel call disarms the timeout */
        if (rc >= 0) return (int)rc;
        int e = errno;
        if (e == ETIMEDOUT) {
            errno = e;
            return -1;
        }
        name_close(*coid);
        *coid = -1;
        if (e != EBADF && e != ESRCH && e != ENOTCONN && e != EINVAL) {
            errno = e;
            return -1;
        }
    }
    return -1;
}

/* Once a second per component: the heartbeat faultd's watchdog needs (steadybeat.h, SB_PULSE_HELLO).
   One table entry per (component, bed): in the one-process build (stationd) every component calls
   this from its own thread in the same process. The first hello on a connection is a message
   (sb_send: connects, and faultd registers us before we go on); every later one is a pulse, which
   never blocks: the kernel queues it on faultd's channel, whatever faultd is doing. A pulse that
   fails (faultd restarted: the old connection is gone) is followed at once by a message hello on a
   new connection, the same one reconnect sb_send makes. A name faultd has no pulse code for
   (not in SB_HELLO_NAMES) always says hello with a message. */
void sb_hello(const char *comp, int bed) {
    static struct { char name[SB_COMP_NAME]; int bed; int coid; int registered; uint64_t last; } tab[SB_MAX_COMPS];
    static int ntab;
    static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
    pthread_mutex_lock(&mu);
    int k;
    for (k = 0; k < ntab; k++)
        if (tab[k].bed == bed && strncmp(tab[k].name, comp, SB_COMP_NAME) == 0) break;
    if (k == ntab) {
        if (ntab == SB_MAX_COMPS) { pthread_mutex_unlock(&mu); return; }
        memset(&tab[k], 0, sizeof tab[k]);
        strncpy(tab[k].name, comp, SB_COMP_NAME - 1);
        tab[k].bed = bed;
        tab[k].coid = -1;
        ntab++;
    }
    uint64_t now = sb_now_ns();
    if (tab[k].last && now - tab[k].last < 1000000000ull) { pthread_mutex_unlock(&mu); return; }
    tab[k].last = now;
    int coid = tab[k].coid, registered = tab[k].registered;
    tab[k].coid = -1;    /* this thread owns the connection until it puts it back */
    pthread_mutex_unlock(&mu);
    int idx = -1;
    for (int i = 0; i < SB_HELLO_NNAMES; i++)
        if (strncmp(comp, SB_HELLO_NAMES[i], SB_COMP_NAME) == 0) idx = i;
    int sent = 0;
    if (idx >= 0 && registered && coid >= 0) {
        if (MsgSendPulse(coid, SB_HELLO_PRIO, SB_PULSE_HELLO, SB_HELLO_VALUE(idx, bed)) == 0) sent = 1;
        else { name_close(coid); coid = -1; }
    }
    if (!sent) {
        sb_hello_t m;
        memset(&m, 0, sizeof m);
        m.h.type = SB_MSG_HELLO;
        m.h.bed = bed;
        strncpy(m.name, comp, sizeof m.name - 1);
        m.pid = getpid();
        registered = sb_send(SB_NAME_FAULT, &coid, &m, sizeof m, NULL, 0) >= 0;
    }
    pthread_mutex_lock(&mu);
    if (tab[k].coid < 0) { tab[k].coid = coid; tab[k].registered = registered && coid >= 0; }
    else if (coid >= 0) name_close(coid);
    pthread_mutex_unlock(&mu);
}

/* This process's mappings (from its own /proc/<pid>/as). Returns the count, or -1.
   sb_maps_keep() opens /proc/self/as once and keeps it, for a process about to give up the
   privileges it needs to open it. */
static int g_asfd = -1;
void sb_maps_keep(void) { if (g_asfd < 0) g_asfd = open("/proc/self/as", O_RDONLY); }
/* this process's /proc/self/as for devctl (the descriptor sb_maps_keep() kept, else opened now; -1 if
   it cannot be: a process without the privileges that did not keep it) */
int sb_self_as(void) {
    if (g_asfd < 0) g_asfd = open("/proc/self/as", O_RDONLY);
    return g_asfd;
}
int sb_maps(procfs_mapinfo **out) {
    int fd = g_asfd >= 0 ? dup(g_asfd) : open("/proc/self/as", O_RDONLY);
    if (fd < 0) return -1;
    int n = 0;
    procfs_mapinfo *m = NULL;
    for (int tries = 0; tries < 4; tries++) {
        int want = 0;
        if (devctl(fd, DCMD_PROC_MAPINFO, NULL, 0, &want) != EOK || want <= 0) break;
        want += 16;
        free(m);
        m = calloc(want, sizeof *m);
        if (!m) break;
        if (devctl(fd, DCMD_PROC_MAPINFO, m, want * sizeof *m, &n) != EOK) { n = 0; break; }
        if (n <= want) break;
    }
    close(fd);
    if (n <= 0) { free(m); return -1; }
    *out = m;
    return n;
}

/* Cap this process's address space at what it maps now plus headroom bytes (RLIMIT_AS).
   Returns the limit set, or 0. */
uint64_t sb_limit_memory(uint64_t headroom) {
    procfs_mapinfo *m;
    int n = sb_maps(&m);
    if (n < 0) return 0;
    uint64_t total = 0;
    for (int i = 0; i < n; i++)
        if (!(m[i].flags & MAP_PHYS)) total += m[i].size;
    free(m);
    struct rlimit rl = {.rlim_cur = total + headroom, .rlim_max = total + headroom};
    if (setrlimit(RLIMIT_AS, &rl) != 0) return 0;
    return total + headroom;
}
