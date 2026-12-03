# Codelab: a QNX 8.0 device driver that can crash without its readers noticing

**Time:** about 45 minutes. **You need:** QNX SDP 8.0 (the free QNX Everywhere licence is enough), a Linux host with QEMU, and this repository.

In a microkernel a driver is an ordinary process. That is what makes it restartable: if it crashes, QNX's System Launch and Monitor (SLM) starts a new one, and nothing else on the system has to die with it. But a restart only helps if the new driver can pick up where the old one stopped, and if its clients can find it again. This codelab walks through the four things that takes, using `ecgd`, the ECG driver from Steadybeat, as the worked example:

1. keep the driver's state outside the process, in POSIX shared memory;
2. publish a device whose file offset means something, so a reader can resume exactly;
3. make clients reconnect by themselves;
4. let SLM do the restarting.

At the end you will crash the driver with `kill -SEGV` and see its readers carry on with the same samples.

## 1. Build and boot the image

```sh
source ~/qnx800/qnxsdp-env.sh
python3 tools/mitdb_convert.py <mitdb_dir> data/sbe      # ECG recordings (see README)
QNX_SDP=~/qnx800 ECG_DIR=data/sbe image/build.sh       # qcc build + mkqnximage --type=qemu
image/run-qemu.sh /tmp/sb.sock 7070                    # console on /tmp/sb.sock
```

Connect to the console with `socat - UNIX-CONNECT:/tmp/sb.sock` (or `tools/qnxsh.py /tmp/sb.sock 'ls /dev/ecg'`). You should see `/dev/ecg/1` to `/dev/ecg/4`.

## 2. Keep the state outside the process

Everything a new instance of the driver needs lives in one shared memory object: the sample ring for each bed, the write position (`head`), the sample clock origin (`t0_ns`), and a start counter. A new instance maps the object, sees a valid magic number, and continues instead of starting over ([target/ecgd/ecgd.c](../target/ecgd/ecgd.c), `map_shm()`):

```c
int fd = shm_open("/steadybeat-ecg", O_RDWR | O_CREAT, 0600);
fstat(fd, &st);
int fresh = st.st_size < (off_t)sizeof(shm_t);
if (fresh) ftruncate(fd, sizeof(shm_t));
g_shm = mmap(NULL, sizeof(shm_t), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
if (fresh || g_shm->magic != SHM_MAGIC) {      /* first start since boot */
    memset(g_shm, 0, sizeof *g_shm);
    g_shm->t0_ns = sb_now_ns();
    g_shm->magic = SHM_MAGIC;
}
g_shm->driver_starts++;                         /* 1 = fresh, >1 = restarted */
```

The object outlives the process because the process manager owns it, not ecgd. The recordings are in shared memory too, but in separate objects (`/steadybeat-rec-NAME`), one per recording: they are read-only data that could be reloaded from disk, and keeping them there only makes a restart cheaper.

**Why this matters:** the sample clock is derived from `t0_ns`, so a restarted driver knows how many samples it "should" have acquired while it was down. A real front-end chip has a small hardware FIFO, usually drained by DMA into a larger ring; ours simulates a 30 s one. On restart, `acquire()` back-fills every missed sample still inside it. Anything older is gone, and the driver says so instead of pretending: it zeroes those samples, adds them to `lost` (visible through a devctl) and prints `ecgd: bed N lost samples A-B`.

## 3. Give the file offset a meaning

A normal character device returns "the next bytes". After a crash, "next" is meaningless to a reader that had an open file descriptor on the old driver. So in ecgd the file offset is the **absolute sample index × 2**, the same on every driver instance. `io_read` serves straight out of the shared ring with zero copies, using an iov that points into the shared memory:

```c
static int io_read(resmgr_context_t *ctp, io_read_t *msg, iofunc_ocb_t *ocb) {
    ...
    shm_bed_t *b = &g_shm->bed[ocb->attr->bed];
    int64_t seq = ocb->offset / 2;               /* absolute sample index */
    if (seq < oldest(b)) seq = oldest(b);
    int64_t want = min(_IO_READ_GET_NBYTES(msg) / 2, b->head - seq);
    SETIOV(&ctp->iov[0], &b->ring[seq % SB_RING], first * 2);   /* + a second part on wrap */
    ocb->offset = (seq + want) * 2;
    _IO_SET_READ_NBYTES(ctp, want * 2);
    return _RESMGR_NPARTS(nparts);
}
```

and a devctl lets a reader put its offset anywhere still in the ring:

```c
case SB_DCMD_SEEK: {
    int64_t seq = *(int64_t *)data;
    if (seq < oldest(b)) seq = oldest(b);
    if (seq > b->head) seq = b->head;
    ocb->offset = seq * 2;
    break;
}
```

The device is published with `resmgr_attach()` once per bed, on a dispatch loop that also receives a 500 ms timer pulse for acquisition (every read and devctl also acquires) (`pulse_attach` + `timer_create` with `SIGEV_PULSE_INIT`). Writes and control commands that change a bed (`SET_RECORD`, `NOISE`) check `ocb->ioflag & _IO_FLAG_WR`, so only a client that opened the device for writing may use them.

## 4. Make the readers resume

When ecgd dies, every call on the old file descriptor fails. The reader (`qrsd`, [target/qrsd/qrsd.c](../target/qrsd/qrsd.c)) asks the driver for `SB_DCMD_INFO` once a second (every fifth 200 ms tick); when that fails it closes the dead descriptor, tries to open `/dev/ecg/N` again on each following tick (without blocking its loop while the driver is away), and seeks to the next sample its detector needs:

```c
if (fd >= 0 && devctl(fd, SB_DCMD_INFO, &ni, sizeof ni, NULL) != EOK) {
    close(fd);                            /* ecgd went away: reconnect to the restarted driver */
    fd = -1;
}
if (fd < 0 && (fd = open(path, O_RDONLY)) >= 0) {
    int64_t at = pl.ck.q.n;               /* the next sample this detector needs */
    devctl(fd, SB_DCMD_SEEK, &at, sizeof at, NULL);
}
```

The samples it missed are still in the shared ring, so it reads them and carries on. The detector never sees a gap.

The same idea works one level up. `qrsd` itself can crash; it sends a checkpoint of its whole detector state to `alarmd` with every update, and on start it asks for it back (`SB_MSG_RESUME`), seeks to the checkpoint's sample, and replays from there. Steadybeat's fault campaign checks that the beats produced this way are identical to an uninterrupted run.

## 5. Make message-passing clients reconnect

Servers that use `name_attach()` get a new channel when they restart, so a client's old connection id goes stale. Wrap `MsgSend` so a stale connection is reopened once ([target/common/sbclient.c](../target/common/sbclient.c)):

```c
int sb_send(const char *name, int *coid, const void *msg, int len, void *reply, int rlen) {
    for (int attempt = 0; attempt < 2; attempt++) {
        if (*coid < 0 && (*coid = name_open(name, 0)) < 0) return -1;
        long rc = MsgSend(*coid, msg, len, reply, rlen);
        if (rc >= 0) return (int)rc;
        int e = errno;
        name_close(*coid);
        *coid = -1;
        if (e != EBADF && e != ESRCH && e != ENOTCONN && e != EINVAL) { errno = e; return -1; }
    }
    return -1;
}
```

Servers built with `name_attach()` also receive an `_IO_CONNECT` message when a client calls `name_open()`; reply `EOK` to it, as every Steadybeat server does at the top of its `MsgReceive` loop.

## 6. Let SLM restart it

Add the driver to SLM's configuration ([image/snippets/slm.custom](../image/snippets/slm.custom)):

```xml
<SLM:component name="sb-ecgd">
  <SLM:depend state="stateless">sb-faultd</SLM:depend>
  <SLM:command>/system/bin/ecgd</SLM:command>
  <SLM:args>-1 208 -2 203 -3 119 -4 100</SLM:args>
  <SLM:waitfor wait="pathname">/dev/ecg/4</SLM:waitfor>
  <SLM:repair>restart</SLM:repair>
</SLM:component>
```

`repair restart` makes SLM start a new instance when this one terminates abnormally. `waitfor` tells SLM (and components that depend on this one) when the driver is ready. `state="stateless"` on the dependency means a restart of the driver does not take down the components that depend on it, which is exactly what we want: they reconnect by themselves.

SLM limits how often it restarts components. For a fault-injection demo that crashes things every few seconds, raise the limit where SLM is started. With `mkqnximage`, put a file with the same name as the builtin snippet in `local/snippets/`; [image/snippets/ifs_start.~30.builtin](../image/snippets/ifs_start.~30.builtin) starts SLM as `slm -Vv -R 600/min`.

## 7. Crash it

On the QNX console:

```sh
pidin -p ecgd                  # note the pid
kill -SEGV <pid>
```

The console shows SLM noticing and the new instance resuming:

```
slm: Component 'sb-ecgd' (pid 573452) terminated by uncaught signal 11
ecgd: resumed, 4 beds, driver start #5
```

`pidin -p ecgd` now shows a new pid. Readers did not stop: on the Steadybeat web page the ECG traces have no gap and the beat counters keep climbing. To check it beat by beat rather than by eye, run the fault campaign, which crashes a random process every 4 s and compares every beat against an uninterrupted host replay:

```sh
tools/run_campaign.sh out/try 5 4 1 data/sbe
cat out/try/campaign.txt       # {"beats": ..., "identical": ..., "missing": 0, ...}
```

## What you have learned

- A QNX driver is a process, so it can be restarted, but only state that outlives the process survives the restart: put it in shared memory.
- Give readers a position they can return to (an absolute file offset plus a seek devctl), and they can resume after a driver restart without losing data.
- Clients of `name_attach()` servers should reopen stale connections themselves.
- SLM's `repair restart` and stateless dependencies turn all of that into a system that heals without a reboot.
- Be honest about the limits: when the driver is down longer than the hardware can buffer, data is lost. Count it and say so.
