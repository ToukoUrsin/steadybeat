# Steadybeat on Fly: QNX SDP 8.0 in QEMU (TCG) plus a small Node web server.
# The QNX image (image/vm/output) is built locally with image/build.sh; it is not in git.
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends qemu-system-x86 qemu-utils socat nodejs ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY image/run-qemu.sh image/snapshot.sh image/
COPY image/vm/output/ifs.bin image/vm/output/disk-qemu.qcow2 image/vm/output/
# Boot QNX once on the builder and save the running system (qcow2 internal snapshot), so a
# cold start resumes it in seconds instead of booting on a 1/16-core machine.
RUN image/snapshot.sh
COPY server server
COPY web web
ENV PORT=8080 QEMU_MEM=128M
EXPOSE 8080
CMD ["node", "server/server.js"]
