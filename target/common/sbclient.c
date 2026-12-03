/* Steadybeat: message-passing client helpers with automatic reconnect. */
#include <errno.h>
#include <string.h>
#include <unistd.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>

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

void sb_hello(const char *comp, int bed) {
    static int coid = -1;
    static uint64_t last;
    uint64_t now = sb_now_ns();
    if (last && now - last < 1000000000ull) return;
    last = now;
    sb_hello_t m;
    memset(&m, 0, sizeof m);
    m.h.type = SB_MSG_HELLO;
    m.h.bed = bed;
    strncpy(m.name, comp, sizeof m.name - 1);
    m.pid = getpid();
    sb_send(SB_NAME_FAULT, &coid, &m, sizeof m, NULL, 0);
}
