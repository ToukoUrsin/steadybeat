/*
 * ecgd: ECG acquisition resource manager.
 *
 * Publishes /dev/ecg/1 .. /dev/ecg/4, one per bed. Each bed is a simulated ECG
 * front-end that replays a real recording (MIT-BIH, 360 Hz, lead MLII) in real time.
 *
 *   read()                         returns int16 samples (ADU, baseline 0); the file
 *                                  offset is the absolute sample index * 2, so a reader
 *                                  can resume exactly where it stopped (SB_DCMD_SEEK)
 *   devctl(SB_DCMD_INFO)           sampling rate, gain, head/oldest index, record...
 *   devctl(SB_DCMD_SET_RECORD)     switch the recording on a bed
 *   devctl(SB_DCMD_NOISE)          inject a lead-off condition
 *
 * The sample ring lives in a POSIX shared memory object, not in this process. If
 * ecgd crashes and SLM restarts it, the new instance maps the same ring, keeps the
 * same sample clock, and back-fills the gap from the simulated front-end's DMA ring
 * (30 s, like an acquisition chip that keeps sampling into RAM while its driver is
 * down), so readers see a continuous signal. A driver outage longer than that loses
 * samples: they are zero-filled, counted (SB_DCMD_INFO .lost) and logged.
 */
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/neutrino.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

struct bed_attr;
struct _iofunc_ocb;
#define IOFUNC_ATTR_T struct bed_attr
#define RESMGR_OCB_T struct _iofunc_ocb
#include <sys/dispatch.h>
#include <sys/iofunc.h>

#include "sbe.h"
#include "sbtrace.h"
#include "steadybeat.h"

#define SHM_NAME  "/steadybeat-ecg"
#define SHM_MAGIC 0x53424543u   /* 'SBEC' */
#define TICK_NS   500000000     /* 500 ms acquisition tick (every read and devctl also acquires) */
#define PULSE_TICK (_PULSE_CODE_MINAVAIL + 1)

typedef struct {
    char     record[16];
    int32_t  gain;
    uint32_t gen;
    uint32_t noise;
    uint32_t pad;
    int64_t  head;
    int64_t  rec_start;     /* sample index at which the current record started playing */
    int64_t  lost;
    int16_t  ring[SB_RING];
} shm_bed_t;

typedef struct {
    uint32_t  magic;
    uint32_t  driver_starts;
    uint64_t  t0_ns;
    shm_bed_t bed[SB_NBEDS];
} shm_t;

struct bed_attr {
    iofunc_attr_t attr;
    int bed;
};

typedef struct {
    int16_t *s;
    uint32_t n;
} rec_t;

static shm_t *g_shm;
static rec_t g_rec[SB_NBEDS];
static struct bed_attr g_attr[SB_NBEDS];

/* Recordings are read from disk once per boot into a shared memory object
   (/dev/shmem/steadybeat-rec-NAME) and only mapped after that, so a restarted ecgd is
   back in milliseconds instead of re-reading megabytes through the disk driver. A
   trailing tag marks a complete copy: a load cut short by a crash is redone. */
#define REC_DONE 0x454e4f44u   /* 'DONE' */
static int map_record(const char *name, int16_t **samples, uint32_t *nsamp, int32_t *gain) {
    char shm[48];
    snprintf(shm, sizeof shm, "/steadybeat-rec-%s", name);
    for (int pass = 0; pass < 2; pass++) {
        int fd = shm_open(shm, O_RDONLY, 0);
        if (fd >= 0) {
            struct stat st;
            fstat(fd, &st);
            void *p = st.st_size > (off_t)(sizeof(sbe_header_t) + 4)
                          ? mmap(NULL, st.st_size, PROT_READ, MAP_SHARED, fd, 0) : MAP_FAILED;
            close(fd);
            if (p != MAP_FAILED) {
                const sbe_header_t *h = p;
                size_t want = sizeof *h + (size_t)h->nsamp * 2 + 4;
                if ((size_t)st.st_size == want && *(const uint32_t *)((const char *)p + want - 4) == REC_DONE) {
                    *samples = (int16_t *)(h + 1);
                    *nsamp = h->nsamp;
                    *gain = h->gain;
                    return EOK;
                }
                munmap(p, st.st_size);
            }
            shm_unlink(shm);   /* incomplete: load it again */
        }
        if (pass) break;
        char path[256];
        snprintf(path, sizeof path, "%s/%s.sbe", SB_DATA_DIR, name);
        FILE *f = fopen(path, "rb");
        if (!f) return errno;
        sbe_header_t h;
        if (fread(&h, sizeof h, 1, f) != 1 || memcmp(h.magic, "SBE1", 4) != 0 || h.fs != SB_FS) {
            fclose(f);
            return EINVAL;
        }
        size_t size = sizeof h + (size_t)h.nsamp * 2 + 4;
        int wfd = shm_open(shm, O_RDWR | O_CREAT | O_TRUNC, 0644);
        if (wfd < 0 || ftruncate(wfd, size) < 0) { int e = errno; fclose(f); if (wfd >= 0) close(wfd); return e; }
        char *w = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, wfd, 0);
        close(wfd);
        if (w == MAP_FAILED) { fclose(f); return errno; }
        memcpy(w, &h, sizeof h);
        int ok = fread(w + sizeof h, 2, h.nsamp, f) == h.nsamp;
        fclose(f);
        if (ok) *(uint32_t *)(w + size - 4) = REC_DONE;
        munmap(w, size);
        if (!ok) { shm_unlink(shm); return EIO; }
    }
    return EIO;
}

static int load_record(int bed, const char *name) {
    static struct { char name[17]; int16_t *s; uint32_t n; int32_t gain; } cache[16];
    int16_t *s = NULL;
    uint32_t n = 0;
    int32_t gain = 0;
    for (int i = 0; i < 16 && cache[i].s; i++)
        if (strcmp(cache[i].name, name) == 0) { s = cache[i].s; n = cache[i].n; gain = cache[i].gain; }
    if (!s) {
        int rc = map_record(name, &s, &n, &gain);
        if (rc != EOK) return rc;
        for (int i = 0; i < 16; i++)
            if (!cache[i].s) { strncpy(cache[i].name, name, 16); cache[i].s = s; cache[i].n = n; cache[i].gain = gain; break; }
    }
    sbe_header_t h = {.nsamp = n, .gain = gain};
    g_rec[bed].s = s;   /* earlier mappings stay: another bed may still play them */
    g_rec[bed].n = h.nsamp;
    shm_bed_t *b = &g_shm->bed[bed];
    if (strncmp(b->record, name, sizeof b->record) != 0) {
        /* a new record starts playing at the current head; sample indices stay monotonic */
        strncpy(b->record, name, sizeof b->record - 1);
        b->rec_start = b->head;
        b->gen++;
    }
    b->gain = h.gain;
    return EOK;
}

static inline int16_t front_end_sample(int bed, int64_t idx) {
    shm_bed_t *b = &g_shm->bed[bed];
    if (b->noise == SB_NOISE_LEADOFF || !g_rec[bed].s) return 0;
    int64_t k = (idx - b->rec_start) % g_rec[bed].n;
    if (k < 0) k += g_rec[bed].n;
    return g_rec[bed].s[k];
}

/* Bring every bed's ring up to the current sample clock. Samples are written in
   chunks and head is published after each chunk, so readers never see a slot that
   is being rewritten. */
static void acquire(void) {
    uint64_t now = sb_now_ns();
    int64_t target = (int64_t)((now - g_shm->t0_ns) / 1000000ull * SB_FS / 1000ull);
    for (int i = 0; i < SB_NBEDS; i++) {
        shm_bed_t *b = &g_shm->bed[i];
        int64_t idx = b->head;
        if (idx >= target) continue;
        if (target - idx > SB_FIFO_MAX) {
            /* older than the front-end's DMA ring: these samples are gone */
            int64_t lost_from = idx, lost_to = target - SB_FIFO_MAX;
            for (int64_t k = lost_to - lost_from > SB_RING ? lost_to - SB_RING : lost_from; k < lost_to; k++)
                b->ring[k % SB_RING] = 0;
            b->lost += lost_to - lost_from;
            __atomic_store_n(&b->head, lost_to, __ATOMIC_RELEASE);
            idx = lost_to;
            printf("ecgd: bed %d lost samples %lld-%lld (front-end ring overflow)\n", i + 1,
                   (long long)lost_from, (long long)lost_to);
            fflush(stdout);
        }
        const rec_t *r = &g_rec[i];
        int silent = b->noise == SB_NOISE_LEADOFF || !r->s;
        int64_t k = silent ? 0 : (idx - b->rec_start) % r->n;
        if (k < 0) k += r->n;
        while (idx < target) {
            int64_t end = target - idx > 512 ? idx + 512 : target;
            for (int64_t pos = idx % SB_RING; idx < end; idx++) {
                b->ring[pos] = silent ? 0 : r->s[k];
                if (++pos == SB_RING) pos = 0;
                if (!silent && ++k == r->n) k = 0;
            }
            __atomic_store_n(&b->head, idx, __ATOMIC_RELEASE);
        }
    }
}

static int64_t oldest(const shm_bed_t *b) {
    int64_t o = b->head - (SB_RING - 1024);   /* keep a margin from the writer */
    return o < 0 ? 0 : o;
}

static int io_read(resmgr_context_t *ctp, io_read_t *msg, iofunc_ocb_t *ocb) {
    int status;
    if ((status = iofunc_read_verify(ctp, msg, ocb, NULL)) != EOK) return status;
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) return ENOSYS;
    acquire();
    shm_bed_t *b = &g_shm->bed[ocb->attr->bed];
    int64_t seq = ocb->offset / 2;
    if (seq < oldest(b)) seq = oldest(b);
    if (seq > b->head) seq = b->head;
    int64_t avail = b->head - seq;
    int64_t want = _IO_READ_GET_NBYTES(msg) / 2;
    if (want > avail) want = avail;
    int nparts = 0;
    if (want > 0) {
        int64_t pos = seq % SB_RING;
        int64_t first = want;
        if (pos + first > SB_RING) first = SB_RING - pos;
        SETIOV(&ctp->iov[0], &b->ring[pos], first * 2);
        nparts = 1;
        if (first < want) {
            SETIOV(&ctp->iov[1], &b->ring[0], (want - first) * 2);
            nparts = 2;
        }
    }
    ocb->offset = (seq + want) * 2;
    _IO_SET_READ_NBYTES(ctp, want * 2);
    return _RESMGR_NPARTS(nparts);
}

static int io_devctl(resmgr_context_t *ctp, io_devctl_t *msg, iofunc_ocb_t *ocb) {
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) return status;
    int bed = ocb->attr->bed;
    shm_bed_t *b = &g_shm->bed[bed];
    void *data = _DEVCTL_DATA(msg->i);
    int nbytes = 0;
    acquire();
    switch (msg->i.dcmd) {
    case SB_DCMD_INFO: {
        sb_ecg_info_t *info = data;
        memset(info, 0, sizeof *info);
        memcpy(info->record, b->record, sizeof info->record);
        info->fs = SB_FS;
        info->gain = b->gain;
        info->head = b->head;
        info->oldest = oldest(b);
        info->lost = b->lost;
        info->t0_ns = g_shm->t0_ns;
        info->gen = b->gen;
        info->noise = b->noise;
        info->driver_starts = g_shm->driver_starts;
        info->rec_start = b->rec_start;
        info->rec_len = g_rec[bed].n;
        nbytes = sizeof *info;
        break;
    }
    case SB_DCMD_SEEK: {
        int64_t seq = *(int64_t *)data;
        if (seq < oldest(b)) seq = oldest(b);
        if (seq > b->head) seq = b->head;
        ocb->offset = seq * 2;
        break;
    }
    case SB_DCMD_SET_RECORD: {
        char name[17] = {0};
        memcpy(name, data, 16);
        for (char *p = name; *p; p++)
            if (!((*p >= '0' && *p <= '9') || (*p >= 'a' && *p <= 'z') || *p == '_' || *p == '-'))
                return EINVAL;
        if ((ocb->ioflag & _IO_FLAG_WR) == 0) return EPERM;   /* needs a write open */
        int rc = load_record(bed, name);
        if (rc != EOK) return rc;
        break;
    }
    case SB_DCMD_NOISE:
        if ((ocb->ioflag & _IO_FLAG_WR) == 0) return EPERM;
        b->noise = *(uint32_t *)data;
        break;
    default:
        return ENOSYS;
    }
    memset(&msg->o, 0, sizeof msg->o);
    msg->o.nbytes = nbytes;
    return _RESMGR_PTR(ctp, &msg->o, sizeof msg->o + nbytes);
}

#ifdef SB_RT_TRACE
static uint64_t g_tick_set_ns;   /* when the acquisition timer was armed: expiry k is due at this + k * TICK_NS */
#endif

static int tick_handler(message_context_t *ctp, int code, unsigned flags, void *handle) {
    (void)ctp; (void)code; (void)flags; (void)handle;
#ifdef SB_RT_TRACE
    {
        uint64_t now = sb_now_ns();
        int64_t k = (int64_t)((now - g_tick_set_ns + TICK_NS / 2) / TICK_NS);
        sb_rt_at(now, SB_RT_ECG_TICK, 0, (int64_t)(g_tick_set_ns + (uint64_t)k * TICK_NS), k);
    }
#endif
    acquire();
    sb_hello("ecgd", 0);
    return 0;
}

static void map_shm(void) {
    int fd = shm_open(SHM_NAME, O_RDWR | O_CREAT, 0600);
    if (fd < 0) { perror("shm_open"); exit(1); }
    struct stat st;
    fstat(fd, &st);
    int fresh = st.st_size < (off_t)sizeof(shm_t);
    if (fresh && ftruncate(fd, sizeof(shm_t)) < 0) { perror("ftruncate"); exit(1); }
    g_shm = mmap(NULL, sizeof(shm_t), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (g_shm == MAP_FAILED) { perror("mmap"); exit(1); }
    close(fd);
    if (fresh || g_shm->magic != SHM_MAGIC) {
        memset(g_shm, 0, sizeof *g_shm);
        g_shm->t0_ns = sb_now_ns();
        g_shm->magic = SHM_MAGIC;
    }
    g_shm->driver_starts++;
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 1024);  /* one write per line: the console is shared with SLM */
    const char *beds[SB_NBEDS] = {"208", "203", "119", "100"};
    int prio = 30, opt;
    while ((opt = getopt(argc, argv, "p:1:2:3:4:")) != -1) {
        switch (opt) {
        case 'p': prio = atoi(optarg); break;
        case '1': case '2': case '3': case '4': beds[opt - '1'] = optarg; break;
        default:
            fprintf(stderr, "usage: ecgd [-p prio] [-1 rec] [-2 rec] [-3 rec] [-4 rec]\n");
            return 1;
        }
    }
    sb_sched(SCHED_FIFO, &prio);
    sb_rt_proc(SB_RT_C_ECGD, 0);

    map_shm();
    sb_rt(SB_RT_T0, 0, (int64_t)g_shm->t0_ns, 0);
    int restarted = g_shm->driver_starts > 1;
    for (int i = 0; i < SB_NBEDS; i++) {
        /* after a restart, keep whatever each bed was playing */
        const char *name = (restarted && g_shm->bed[i].record[0]) ? g_shm->bed[i].record : beds[i];
        char nm[17] = {0};
        strncpy(nm, name, 16);
        int rc = load_record(i, nm);
        if (rc != EOK) fprintf(stderr, "ecgd: bed %d: record %s: %s\n", i + 1, nm, strerror(rc));
    }

    dispatch_t *dpp = dispatch_create();
    if (!dpp) { perror("dispatch_create"); return 1; }
    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof rattr);
    rattr.nparts_max = 2;
    rattr.msg_max_size = 2048;
    static resmgr_connect_funcs_t cfuncs;
    static resmgr_io_funcs_t iofuncs;
    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &cfuncs, _RESMGR_IO_NFUNCS, &iofuncs);
    iofuncs.read = io_read;
    iofuncs.devctl = io_devctl;

    for (int i = 0; i < SB_NBEDS; i++) {
        char path[32];
        snprintf(path, sizeof path, "/dev/ecg/%d", i + 1);
        iofunc_attr_init(&g_attr[i].attr, S_IFCHR | 0664, NULL, NULL);
        g_attr[i].bed = i;
#ifdef SB_MONO
        /* one process (stationd): the detectors open these paths from this same process */
        int rflags = _RESMGR_FLAG_SELF;
#else
        int rflags = 0;
#endif
        if (resmgr_attach(dpp, &rattr, path, _FTYPE_ANY, rflags, &cfuncs, &iofuncs, &g_attr[i]) == -1) {
            perror("resmgr_attach");
            return 1;
        }
    }

    /* acquisition tick, delivered as a pulse at our priority */
    int code = pulse_attach(dpp, MSG_FLAG_ALLOC_PULSE, 0, tick_handler, NULL);
    int coid = message_connect(dpp, MSG_FLAG_SIDE_CHANNEL);
    struct sigevent ev;
    SIGEV_PULSE_INIT(&ev, coid, prio, code, 0);
    timer_t tid;
    timer_create(CLOCK_MONOTONIC, &ev, &tid);
    struct itimerspec its = {.it_value = {0, TICK_NS}, .it_interval = {0, TICK_NS}};
#ifdef SB_RT_TRACE
    g_tick_set_ns = sb_now_ns();
#endif
    timer_settime(tid, 0, &its, NULL);

    acquire();
    printf("ecgd: %s, %d beds, driver start #%u\n", restarted ? "resumed" : "started",
           SB_NBEDS, g_shm->driver_starts);
    fflush(stdout);

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    for (;;) {
        if ((ctp = dispatch_block(ctp)) == NULL) { perror("dispatch_block"); return 1; }
        dispatch_handler(ctp);
    }
}
