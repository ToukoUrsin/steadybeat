/*
 * stationd: the same Steadybeat components built as threads of ONE process.
 *
 * This is the fair baseline for the recall replay: the way a monolithic central
 * station is built. Same source files (each compiled with its main() renamed), same
 * thread priorities, same checkpoints in shared memory, same SLM restart policy, same
 * 16 MB of memory headroom. Only the process boundaries are gone: ecgd, alarmd,
 * beatnet, the four qrsd and gatewayd share one address space, one set of privileges
 * and one fate. faultd (registry, watchdog, fault injection) stays a separate process
 * in both builds, the way a hardware watchdog would.
 *
 * A thread cannot be killed and restarted on its own safely, so every repair
 * (a crash, the watchdog) restarts the whole station.
 *
 *   stationd [-n]   -n: every qrsd thread runs with -n (no checkpoint resume): after a station
 *                   restart the detectors start fresh at the newest sample, the way a plain
 *                   monolith without checkpoints would (MONO=1 NO_RESUME=1 image/build.sh)
 */
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "steadybeat.h"

int ecgd_main(int, char **);
int alarmd_main(int, char **);
int beatnet_main(int, char **);
int qrsd1_main(int, char **);
int qrsd2_main(int, char **);
int qrsd3_main(int, char **);
int qrsd4_main(int, char **);
int gatewayd_main(int, char **);

typedef struct {
    const char *name;
    int (*fn)(int, char **);
    const char *ready;    /* pathname that appears when it is serving, or NULL */
    char *argv[5];        /* room for one more option, then the NULL getopt expects */
} comp_t;

static comp_t g_comps[] = {
    {"ecgd", ecgd_main, "/dev/ecg/4", {"ecgd"}},
    {"alarmd", alarmd_main, "/dev/name/local/steadybeat/alarm", {"alarmd"}},
    {"beatnet", beatnet_main, "/dev/name/local/steadybeat/beatnet", {"beatnet"}},
    {"qrsd1", qrsd1_main, NULL, {"qrsd", "-b", "1"}},
    {"qrsd2", qrsd2_main, NULL, {"qrsd", "-b", "2"}},
    {"qrsd3", qrsd3_main, NULL, {"qrsd", "-b", "3"}},
    {"qrsd4", qrsd4_main, NULL, {"qrsd", "-b", "4"}},
    {"gatewayd", gatewayd_main, NULL, {"gatewayd"}},
};

static void *run(void *arg) {
    comp_t *c = arg;
    int argc = 0;
    while (argc < 4 && c->argv[argc]) argc++;
    optind = 1;   /* getopt state is per process: components start one after another */
    int rc = c->fn(argc, c->argv);
    /* a component that returns has failed; in one process that is the station failing */
    printf("stationd: %s stopped (%d): the station exits\n", c->name, rc);
    fflush(stdout);
    exit(rc ? rc : 1);
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 1024);
    int opt, noresume = 0;
    while ((opt = getopt(argc, argv, "n")) != -1)
        if (opt == 'n') noresume = 1;
    if (noresume) {   /* qrsd -b N  becomes  qrsd -n -b N */
        for (unsigned i = 0; i < sizeof g_comps / sizeof *g_comps; i++) {
            comp_t *c = &g_comps[i];
            if (strncmp(c->name, "qrsd", 4) != 0) continue;
            c->argv[3] = c->argv[2];
            c->argv[2] = c->argv[1];
            c->argv[1] = "-n";
        }
        printf("stationd: -n: detectors start fresh after a restart (no checkpoint resume)\n");
    }
    pthread_attr_t pa;
    pthread_attr_init(&pa);
    pthread_attr_setstacksize(&pa, 512 * 1024);
    pthread_attr_setinheritsched(&pa, PTHREAD_INHERIT_SCHED);
    for (unsigned i = 0; i < sizeof g_comps / sizeof *g_comps; i++) {
        comp_t *c = &g_comps[i];
        pthread_t t;
        if (pthread_create(&t, &pa, run, c) != EOK) { printf("stationd: cannot start %s\n", c->name); return 1; }
        /* the next component may start once this one has parsed its options (and is serving) */
        for (int w = 0; w < 300; w++) {
            usleep(20000);
            if (w >= 10 && (!c->ready || access(c->ready, F_OK) == 0)) break;
        }
    }
    sleep(1);
    uint64_t cap = sb_limit_memory(SB_MEM_HEADROOM);
    printf("stationd: %u components as threads of pid %d, memory limit %llu KB\n",
           (unsigned)(sizeof g_comps / sizeof *g_comps), (int)getpid(), (unsigned long long)(cap >> 10));
    fflush(stdout);
    for (;;) pause();
}
