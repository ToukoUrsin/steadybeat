# Steadybeat
#   make host     build the host tools (sbdetect, sbreplay) with gcc
#   make qnx      cross-compile the QNX 8.0 binaries (needs qnxsdp-env.sh sourced)
#   make mono     the same components as threads of one process (build/qnx-mono/stationd)
COMMON_SRC = target/common/qrs.c target/common/beatfeat.c target/common/beatnet.c
CFLAGS = -O2 -Wall -Wextra -Wno-unused-parameter -Itarget/common

QNX_CC = qcc -Vgcc_ntox86_64
QNX = build/qnx
DAEMONS = ecgd qrsd beatnet alarmd faultd gatewayd

host: build/host/sbdetect build/host/sbreplay

build/host/sbdetect: target/sbdetect/sbdetect.c $(COMMON_SRC) target/common/*.h
	mkdir -p build/host && gcc $(CFLAGS) -o $@ target/sbdetect/sbdetect.c $(COMMON_SRC) -lm

build/host/sbreplay: target/sbreplay/sbreplay.c target/common/pipeline.c $(COMMON_SRC) target/common/*.h
	mkdir -p build/host && gcc $(CFLAGS) -o $@ target/sbreplay/sbreplay.c target/common/pipeline.c $(COMMON_SRC) -lm

qnx: $(addprefix $(QNX)/,$(DAEMONS) sbdetect)

$(QNX)/sbdetect: target/sbdetect/sbdetect.c $(COMMON_SRC) target/common/*.h
	mkdir -p $(QNX) && $(QNX_CC) $(CFLAGS) -o $@ target/sbdetect/sbdetect.c $(COMMON_SRC) -lm

$(QNX)/ecgd: target/ecgd/ecgd.c target/common/sbclient.c target/common/*.h
	mkdir -p $(QNX) && $(QNX_CC) $(CFLAGS) -o $@ target/ecgd/ecgd.c target/common/sbclient.c

$(QNX)/qrsd: target/qrsd/qrsd.c target/common/pipeline.c target/common/sbclient.c $(COMMON_SRC) target/common/*.h
	mkdir -p $(QNX) && $(QNX_CC) $(CFLAGS) -o $@ target/qrsd/qrsd.c target/common/pipeline.c target/common/sbclient.c $(COMMON_SRC) -lm

$(QNX)/beatnet: target/beatnet/beatnet_server.c target/common/beatnet.c target/common/sbclient.c target/common/*.h
	mkdir -p $(QNX) && $(QNX_CC) $(CFLAGS) -o $@ target/beatnet/beatnet_server.c target/common/beatnet.c target/common/sbclient.c -lm

$(QNX)/alarmd: target/alarmd/alarmd.c target/common/sbclient.c target/common/*.h
	mkdir -p $(QNX) && $(QNX_CC) $(CFLAGS) -o $@ target/alarmd/alarmd.c target/common/sbclient.c

$(QNX)/faultd: target/faultd/faultd.c target/common/sbclient.c target/common/*.h
	mkdir -p $(QNX) && $(QNX_CC) $(CFLAGS) -o $@ target/faultd/faultd.c target/common/sbclient.c

$(QNX)/gatewayd: target/gatewayd/gatewayd.c target/common/sbclient.c target/common/*.h
	mkdir -p $(QNX) && $(QNX_CC) $(CFLAGS) -o $@ target/gatewayd/gatewayd.c target/common/sbclient.c -lsocket

# stationd: the same components as threads of one process (recall replay baseline)
mono: $(QNX)/faultd
	tools/build_mono.sh

clean:
	rm -rf build

.PHONY: host qnx mono clean
