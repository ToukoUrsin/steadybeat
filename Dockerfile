# Steadybeat on Fly: QNX SDP 8.0 in QEMU (TCG) plus a small Node web server.
# The QNX image (image/vm/output) is built locally with image/build.sh; it is not in git.
FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends qemu-system-x86 nodejs ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server server
COPY web web
COPY image/run-qemu.sh image/run-qemu.sh
COPY image/vm/output/ifs.bin image/vm/output/disk-qemu.qcow2 image/vm/output/
ENV PORT=8080 QEMU_MEM=128M
EXPOSE 8080
CMD ["node", "server/server.js"]
