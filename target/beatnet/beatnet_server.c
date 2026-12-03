/*
 * beatnet: the beat classifier as a QNX message-passing server.
 *
 * qrsd sends SB_MSG_CLASSIFY with 96 beat features and gets the class (N S V F Q)
 * and probabilities back. The model is a 96-32-16-5 multilayer perceptron trained
 * offline on the MIT-BIH DS1 records (weights compiled in).
 */
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>

#include "beatnet.h"
#include "steadybeat.h"

static void *hello_thread(void *arg) {
    (void)arg;
    for (;;) {
        sb_hello("beatnet", 0);
        usleep(1000000);
    }
    return NULL;
}

int main(int argc, char **argv) {
    setvbuf(stdout, NULL, _IOLBF, 1024);  /* one write per line: the console is shared with SLM */
    int prio = 20, opt;
    while ((opt = getopt(argc, argv, "p:")) != -1)
        if (opt == 'p') prio = atoi(optarg);
    name_attach_t *att = name_attach(NULL, SB_NAME_BEATNET, 0);
    if (!att) { perror("name_attach"); return 1; }
    struct sched_param sp = {.sched_priority = prio};
    pthread_setschedparam(pthread_self(), SCHED_RR, &sp);
    pthread_t t;
    pthread_create(&t, NULL, hello_thread, NULL);
    printf("beatnet: %d parameters, serving %s\n", beatnet_nparams(), SB_NAME_BEATNET);
    fflush(stdout);

    union {
        struct _pulse pulse;
        uint16_t type;
        struct _io_connect connect;
        sb_classify_t classify;
    } msg;
    for (;;) {
        rcvid_t rcvid = MsgReceive(att->chid, &msg, sizeof msg, NULL);
        if (rcvid == -1) continue;
        if (rcvid == 0) {
            if (msg.pulse.code == _PULSE_CODE_DISCONNECT) ConnectDetach(msg.pulse.scoid);
            continue;
        }
        if (msg.type == _IO_CONNECT) { MsgReply(rcvid, EOK, NULL, 0); continue; }
        if (msg.type > _IO_BASE && msg.type <= _IO_MAX) { MsgError(rcvid, ENOSYS); continue; }
        if (msg.type != SB_MSG_CLASSIFY) { MsgError(rcvid, ENOSYS); continue; }
        sb_classify_reply_t rep;
        rep.cls = beatnet_classify(msg.classify.feat, rep.prob);
        MsgReply(rcvid, EOK, &rep, sizeof rep);
    }
}
