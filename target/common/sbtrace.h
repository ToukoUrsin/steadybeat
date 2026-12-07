/*
 * Steadybeat real-time trace (measurement builds only: RT_TRACE=1 image/build.sh).
 *
 * Every process appends fixed-size records to one ring in a POSIX shared memory object
 * (/dev/shmem/steadybeat-rt): a CLOCK_MONOTONIC timestamp, a record kind, a bed and two
 * values. Writing a record is a clock read, an atomic add and a few stores: no system call
 * other than the clock, no lock, no I/O, so tracing does not change who waits for whom.
 * gatewayd dumps the ring to the trial runner at the end of a run ({"cmd":"rt"}), and
 * tools/rt_summary.py turns it into the timing distributions in evidence/realtime/.
 *
 * Without SB_RT_TRACE every call below compiles to nothing.
 */
#ifndef STEADYBEAT_SBTRACE_H
#define STEADYBEAT_SBTRACE_H

#include <pthread.h>
#include <sched.h>
#include <stdint.h>
#include "steadybeat.h"

enum {
    SB_RT_PROC = 1,      /* a process started: bed = component*10 + bed, a = pid, b = policy*1000 + priority (as the kernel reports them) */
    SB_RT_ECG_TICK,      /* ecgd 500 ms acquisition timer handled: a = nominal expiry, b = expiry number */
    SB_RT_QRS_WAKE,      /* qrsd woke for a 200 ms cycle: a = the absolute deadline it slept until, b = cycle number */
    SB_RT_QRS_DONE,      /* qrsd cycle finished, update delivered to alarmd: a = samples processed (next sample index), b = beats in the update */
    SB_RT_BEAT,          /* qrsd emitted a beat (detected and classified): a = beat id, b = R-peak sample index */
    SB_RT_AL_RECV,       /* alarmd received an update: a = n, b = beats */
    SB_RT_AL_DONE,       /* alarmd finished running the rules on that update: a = n, b = beats */
    SB_RT_AL_BEAT,       /* alarmd ran the beat rules on a beat: a = beat id, b = R-peak sample index */
    SB_RT_T0,            /* ecgd's sample clock: a = CLOCK_MONOTONIC time of sample index 0 */
    SB_RT_GW_START,      /* gatewayd started: a = pid */
    SB_RT_GW_CMD,        /* gatewayd received a request line: a = length */
    SB_RT_WD_KILL,       /* faultd's watchdog killed a server: bed = 0 alarmd, 1 ecgd, 2 gatewayd; a = pid */
    SB_RT_AL_TICK,       /* alarmd 200 ms rule/watchdog timer handled: a = nominal expiry, b = expiry number */
    SB_RT_MARK,          /* trial runner's marker through gatewayd: a = 1 fault phase start, 2 fault phase end, 3 injection */
    SB_RT_GW_WORKER,     /* gatewayd started a find worker thread (the thread storm): a = find workers now running */
};
enum { SB_RT_C_ECGD = 1, SB_RT_C_QRSD, SB_RT_C_ALARMD, SB_RT_C_BEATNET, SB_RT_C_FAULTD, SB_RT_C_GATEWAYD };

#define SB_RT_SHM "/steadybeat-rt"
#define SB_RT_N   65536            /* records in the ring (2 MB); a 2-minute trial writes about 12,000 */

typedef struct { uint64_t t; uint32_t kind; int32_t bed; int64_t a, b; } sb_rt_rec_t;
typedef struct { uint64_t next; uint64_t pad[3]; sb_rt_rec_t r[SB_RT_N]; } sb_rt_ring_t;

#ifdef SB_RT_TRACE
#include <fcntl.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

static sb_rt_ring_t *sb_rt_ring;

static inline sb_rt_ring_t *sb_rt_map(void) {
    if (sb_rt_ring) return sb_rt_ring;
    int fd = shm_open(SB_RT_SHM, O_RDWR | O_CREAT, 0644);
    if (fd < 0) return NULL;
    struct stat st;
    if (fstat(fd, &st) == 0 && st.st_size < (off_t)sizeof(sb_rt_ring_t)) ftruncate(fd, sizeof(sb_rt_ring_t));
    void *p = mmap(NULL, sizeof(sb_rt_ring_t), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (p != MAP_FAILED) sb_rt_ring = p;
    return sb_rt_ring;
}

static inline void sb_rt_at(uint64_t t, uint32_t kind, int bed, int64_t a, int64_t b) {
    sb_rt_ring_t *g = sb_rt_map();
    if (!g) return;
    uint64_t i = __atomic_fetch_add(&g->next, 1, __ATOMIC_RELAXED);
    sb_rt_rec_t *r = &g->r[i % SB_RT_N];
    __atomic_store_n(&r->kind, 0, __ATOMIC_RELAXED);   /* incomplete while being written */
    r->t = t; r->bed = bed; r->a = a; r->b = b;
    __atomic_store_n(&r->kind, kind, __ATOMIC_RELEASE);
}
static inline void sb_rt(uint32_t kind, int bed, int64_t a, int64_t b) { sb_rt_at(sb_now_ns(), kind, bed, a, b); }

/* record this thread's scheduling policy and priority, as the kernel reports them */
static inline void sb_rt_proc(int comp, int bed) {
    struct sched_param sp;
    int pol = 0;
    pthread_getschedparam(pthread_self(), &pol, &sp);
    sb_rt(SB_RT_PROC, comp * 10 + bed, getpid(), (int64_t)pol * 1000 + sp.sched_priority);
}
#else
#define sb_rt_map() ((void *)0)
#define sb_rt_at(t, kind, bed, a, b) ((void)0)
#define sb_rt(kind, bed, a, b) ((void)0)
#define sb_rt_proc(comp, bed) ((void)0)
#endif

/* The scheduling the process asks for. FLAT_PRIO=1 image/build.sh (SB_FLAT_PRIO) is the
   measurement's "without priorities" build: the process keeps the policy and priority SLM
   started it with, which are exactly gatewayd's, and *prio is set to that priority so its
   timer pulses arrive at it too. The normal build sets SCHED_FIFO / SCHED_RR as before. */
static inline void sb_sched(int policy, int *prio) {
#ifdef SB_FLAT_PRIO
    struct sched_param cur;
    int pol;
    (void)policy;
    if (pthread_getschedparam(pthread_self(), &pol, &cur) == 0) *prio = cur.sched_priority;
#else
    struct sched_param sp = {.sched_priority = *prio};
    pthread_setschedparam(pthread_self(), policy, &sp);
#endif
}

#endif
