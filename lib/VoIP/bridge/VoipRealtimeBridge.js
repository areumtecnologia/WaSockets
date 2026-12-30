"use strict";

Object.defineProperty(exports, "__esModule", { value: true });

const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const audioUtils = require("../utils/audio");

/**
 * Reusable real-time bridge connecting a WaClient or makeWASocket instance
 * to a Socket.IO server (or any compatible transport implementing emit/on).
 *
 * Eliminates boilerplate when building web softphones, call centers, or telemetry dashboards.
 */
class VoipRealtimeBridge extends EventEmitter {
    /**
     * @param {Object} source - WaClient instance or makeWASocket instance
     * @param {Object} io - Socket.IO Server/Namespace (or compatible { emit, on, off })
     * @param {Object} [options={}]
     * @param {string} [options.recordingsDir] - Directory where WAV call recordings are saved
     * @param {string} [options.recordingsUrlPrefix='/recordings'] - Public URL prefix for recordings
     * @param {number} [options.defaultDurationMs=300000] - Default max call duration
     * @param {boolean|Function} [options.autoAnswer=false] - Auto-answer boolean or predicate(incomingCall) => boolean
     * @param {number} [options.autoAnswerDelayMs=1000] - Delay before auto-answering
     * @param {number} [options.audioWaveformPoints=32] - Downsampled waveform points per audio packet
     * @param {number} [options.maxHistory=50] - Maximum recent call summaries kept in memory
     * @param {Function} [options.onLog] - Optional log hook ({ type, message, meta, timestamp })
     */
    constructor(source, io, options = {}) {
        super();
        if (!io || typeof io.emit !== "function" || typeof io.on !== "function") {
            throw new Error("VoipRealtimeBridge requires a Socket.IO server or compatible transport with emit() and on().");
        }

        this.io = io;
        this.options = {
            recordingsDir: options.recordingsDir || null,
            recordingsUrlPrefix: options.recordingsUrlPrefix || "/recordings",
            defaultDurationMs: options.defaultDurationMs ?? 300_000,
            autoAnswer: options.autoAnswer ?? false,
            autoAnswerDelayMs: options.autoAnswerDelayMs ?? 1000,
            audioWaveformPoints: options.audioWaveformPoints ?? 32,
            maxHistory: options.maxHistory ?? 50,
            onLog: typeof options.onLog === "function" ? options.onLog : null,
        };

        this.source = null;
        this.isWaClient = false;
        this.connectionState = "disconnected";
        this.me = null;
        this.qr = null;
        this.qrDataUrl = null;
        this.autoAnswerBot = typeof this.options.autoAnswer === "boolean" ? this.options.autoAnswer : false;

        this.currentCall = null;
        this.activeScreenMonitor = null;
        this.isSharingScreen = false;
        this.currentRecordingFile = null;
        this.recentCalls = [];
        this.destroyed = false;

        this._sourceCleanups = [];
        this._callCleanups = [];
        this._connectedSockets = new Set();
        this._ioConnectionHandler = (socket) => this._handleClientSocket(socket);

        this.io.on("connection", this._ioConnectionHandler);

        if (source) {
            this.attachSource(source);
        }
    }

    _log(message, type = "system", meta = null) {
        const entry = {
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            timestamp: new Date().toLocaleTimeString("pt-BR", { hour12: false }),
            type,
            message,
            meta,
        };
        if (this.options.onLog) {
            try { this.options.onLog(entry); } catch {}
        }
        this.emit("log", entry);
        return entry;
    }

    _getSock() {
        if (!this.source) return null;
        return this.isWaClient ? (this.source.sock || this.source.rawSocket || null) : this.source;
    }

    /**
     * Attaches (or re-attaches after socket reconnect) a WaClient or makeWASocket source.
     * @param {Object} source
     */
    attachSource(source) {
        this._detachSource();
        this.source = source;
        this.isWaClient = Boolean(source && typeof source.getStatus === "function" && source.voip);

        if (!source) return this;

        if (this.isWaClient) {
            const st = source.getStatus();
            this.connectionState = st.connected ? "open" : (st.state || "disconnected");
            this.me = st.me || null;
            this.qr = st.qr || null;
            this.qrDataUrl = st.qrDataUrl || null;

            const onStatus = (ev) => {
                const next = ev?.current || ev?.status || source.status;
                this.connectionState = next === "connected" ? "open" : next;
                this.me = source.user || source.sock?.authState?.creds?.me || this.me;
                if (this.connectionState === "open") {
                    this.qr = null;
                    this.qrDataUrl = null;
                }
                this.io.emit("wa:connection", {
                    state: this.connectionState,
                    me: this.me,
                    qr: this.qrDataUrl || this.qr,
                    rawQr: this.qr,
                });
            };
            const onQr = async (qrEvent) => {
                this.connectionState = "qr_ready";
                this.qr = qrEvent?.qr || qrEvent;
                let dataUrl = qrEvent?.base64 || null;
                if (!dataUrl && typeof qrEvent?.toDataURL === "function") {
                    try {
                        dataUrl = await qrEvent.toDataURL();
                    } catch {}
                }
                this.qrDataUrl = dataUrl;
                this.io.emit("wa:connection", {
                    state: "qr_ready",
                    qr: this.qrDataUrl || this.qr,
                    rawQr: this.qr,
                });
            };
            const onIncoming = (callCtx) => this._handleIncomingOffer(callCtx);
            const onCallUpdated = (upd) => {
                if (upd?.isVideo) {
                    this.io.emit("call:incoming:updated", { callId: upd.callId, isVideo: true });
                }
            };
            const onCallStatus = (calls) => this._handleRawCallSignaling(calls);

            source.on("status.change", onStatus);
            source.on("qr", onQr);
            source.on("call.incoming", onIncoming);
            source.on("call.updated", onCallUpdated);
            source.on("call.status", onCallStatus);

            this._sourceCleanups.push(() => {
                source.off?.("status.change", onStatus);
                source.off?.("qr", onQr);
                source.off?.("call.incoming", onIncoming);
                source.off?.("call.updated", onCallUpdated);
                source.off?.("call.status", onCallStatus);
            });
        } else if (source.ev && typeof source.ev.on === "function") {
            const onConnUpdate = (update) => {
                const { connection, qr, lastDisconnect } = update || {};
                if (qr) {
                    this.connectionState = "qr_ready";
                    this.qr = qr;
                    this.io.emit("wa:connection", { state: "qr_ready", qr, rawQr: qr });
                }
                if (connection === "open") {
                    this.connectionState = "open";
                    this.qr = null;
                    this.qrDataUrl = null;
                    this.me = source.authState?.creds?.me || source.user || null;
                    this.io.emit("wa:connection", { state: "open", me: this.me });
                } else if (connection === "close") {
                    this.connectionState = "disconnected";
                    this.me = null;
                    const statusCode = lastDisconnect?.error?.output?.statusCode;
                    this.io.emit("wa:connection", { state: "disconnected", statusCode });
                }
            };
            const onReceived = (incoming) => this._handleIncomingOffer(incoming);
            const onUpdated = (upd) => {
                if (upd?.isVideo) {
                    this.io.emit("call:incoming:updated", { callId: upd.callId, isVideo: true });
                }
            };
            const onCall = (calls) => this._handleRawCallSignaling(calls);

            source.ev.on("connection.update", onConnUpdate);
            source.ev.on("call.received", onReceived);
            source.ev.on("call.updated", onUpdated);
            source.ev.on("call", onCall);

            this._sourceCleanups.push(() => {
                source.ev.off?.("connection.update", onConnUpdate);
                source.ev.off?.("call.received", onReceived);
                source.ev.off?.("call.updated", onUpdated);
                source.ev.off?.("call", onCall);
            });
        }

        return this;
    }

    _detachSource() {
        for (const fn of this._sourceCleanups) {
            try { fn(); } catch {}
        }
        this._sourceCleanups = [];
    }

    _handleIncomingOffer(incoming) {
        if (!incoming) return;
        const callId = incoming.id || incoming.callId;
        const from = incoming.from || incoming.chatId || "";
        const isVideo = Boolean(incoming.isVideo);

        this._log(`Incoming call from ${from} (${isVideo ? "video" : "voice"}) [${callId}]`, "incoming");
        this.io.emit("call:incoming", {
            callId,
            from,
            isVideo,
            date: incoming.date || new Date().toISOString(),
        });

        const shouldAutoAnswer = typeof this.options.autoAnswer === "function"
            ? Boolean(this.options.autoAnswer(incoming))
            : Boolean(this.autoAnswerBot);

        if (shouldAutoAnswer) {
            const delay = Math.max(0, Number(this.options.autoAnswerDelayMs) || 0);
            const t = setTimeout(async () => {
                try {
                    await this.acceptCall(callId, from, { isVideo });
                } catch (err) {
                    this._log(`Auto-answer failed: ${err.message}`, "error");
                }
            }, delay);
            t.unref?.();
        }
    }

    _handleRawCallSignaling(calls) {
        if (!Array.isArray(calls)) return;
        for (const call of calls) {
            if (!call) continue;
            if (call.status === "terminate" || call.status === "reject" || call.status === "timeout") {
                const norm = (s) => String(s || "").toLowerCase().trim();
                if (this.currentCall && (!call.id || norm(this.currentCall.callId) === norm(call.id))) {
                    this.cleanupActiveCall(call.status);
                }
            }
        }
    }

    /**
     * Places an outbound call and binds it to the realtime bridge.
     */
    async dial(target, options = {}) {
        if (!this.source) throw new Error("No WaClient/socket attached to VoipRealtimeBridge.");
        const cleanNumber = String(target || "").replace(/\D/g, "");
        if (!cleanNumber) throw new Error("Target phone number is required.");

        if (this.currentCall) {
            await this.clearActiveCall();
        }

        const isVideo = Boolean(options.isVideo);
        const callOpts = {
            ...options,
            durationMs: options.durationMs ?? this.options.defaultDurationMs,
            audioSource: options.audioSource ?? "live",
            isVideo,
        };

        const call = this.isWaClient
            ? await this.source.voip.call(cleanNumber, callOpts)
            : await this.source.call(cleanNumber, callOpts);

        this.bindActiveCall(call, { isVideo, target: cleanNumber, direction: "outbound" });
        return call;
    }

    /**
     * Accepts an incoming call and binds it to the realtime bridge.
     */
    async acceptCall(callId, from, options = {}) {
        if (!this.source) throw new Error("No WaClient/socket attached to VoipRealtimeBridge.");
        if (this.currentCall) {
            await this.clearActiveCall();
        }
        const audioOnly = Boolean(options.audioOnly);
        const desiredVideo = audioOnly ? false : (options.isVideo !== undefined ? Boolean(options.isVideo) : undefined);
        const callOpts = {
            ...options,
            isVideo: desiredVideo,
            audioOnly,
            durationMs: options.durationMs ?? this.options.defaultDurationMs,
            audioSource: options.audioSource ?? "live",
        };

        const call = this.isWaClient
            ? await this.source.voip.acceptCall(callId, from, callOpts)
            : await this.source.acceptCall(callId, from, callOpts);

        this.bindActiveCall(call, { isVideo: Boolean(call.isVideo), target: from, direction: "inbound" });
        return call;
    }

    /**
     * Rejects an incoming call.
     */
    async rejectCall(callId, from, reason = 0) {
        if (!this.source) return;
        if (this.isWaClient) {
            await this.source.voip.rejectCall(callId, from, reason);
        } else if (typeof this.source.rejectCall === "function") {
            await this.source.rejectCall(callId, from, reason);
        }
        this.cleanupActiveCall("rejected");
    }

    /**
     * Hangs up the currently active call.
     */
    async hangup(reason = "local_hangup") {
        if (this.currentCall?.instance) {
            try {
                if (typeof this.currentCall.instance.end === "function") {
                    await this.currentCall.instance.end(reason);
                } else if (typeof this.currentCall.instance.hangup === "function") {
                    await this.currentCall.instance.hangup();
                }
            } catch {}
        }
        this.cleanupActiveCall(reason);
    }

    async clearActiveCall() {
        const sock = this._getSock();
        if (sock?.clearActiveCall) {
            await sock.clearActiveCall();
        }
        this.cleanupActiveCall("cleared");
    }

    /**
     * Lists available host displays/monitors for screen sharing.
     */
    async listScreens(forceRefresh = false) {
        if (this.isWaClient && typeof this.source.listScreens === "function") {
            return this.source.listScreens(forceRefresh);
        }
        const sock = this._getSock();
        if (sock?.voip?.listScreens) {
            return sock.voip.listScreens(forceRefresh);
        }
        const { listScreens } = await import("../engine/index.mjs");
        return listScreens(forceRefresh);
    }

    /**
     * Binds an ActiveCall or CallContext instance to Socket.IO telemetry & media channels.
     */
    bindActiveCall(call, meta = {}) {
        this._detachCallListeners();

        const callId = call.callId || call.id;
        const target = meta.target || call.fromNumber || call.from || call.peer?.phoneNumber || "";
        const direction = meta.direction || call.direction || "outbound";
        const isVideo = Boolean(meta.isVideo ?? call.isVideo);
        const startTime = call.startTime || Date.now();

        this.isSharingScreen = Boolean(call.isSharingScreen);
        this.activeScreenMonitor = call.activeScreenMonitor || null;
        this.currentRecordingFile = call.recordingPath || null;

        this.currentCall = {
            callId,
            instance: call,
            target,
            direction,
            isVideo,
            state: "calling",
            startTime,
            connectedTime: call.connectedTime || null,
            isSharingScreen: this.isSharingScreen,
            activeScreenMonitor: this.activeScreenMonitor,
            isRecording: Boolean(call.isRecording),
        };

        let rxAudioPackets = 0;
        let txAudioPackets = 0;
        let rxVideoFrames = 0;
        let txVideoFrames = 0;
        const wfPoints = Math.max(8, Number(this.options.audioWaveformPoints) || 32);

        const listen = (ev, fn) => {
            call.on(ev, fn);
            this._callCleanups.push(() => call.off?.(ev, fn));
        };

        this.io.emit("call:state", this._serializeActiveCall());

        listen("ringing", () => {
            if (this.currentCall) this.currentCall.state = "ringing";
            this.io.emit("call:state", {
                ...this._serializeActiveCall(),
                ringElapsed: Date.now() - startTime,
            });
        });

        listen("connected", () => {
            const now = Date.now();
            if (this.currentCall) {
                this.currentCall.state = "connected";
                this.currentCall.connectedTime = now;
            }
            this.io.emit("call:state", {
                ...this._serializeActiveCall(),
                latency: now - startTime,
            });
        });

        listen("audio", (pcm) => {
            rxAudioPackets++;
            const { rms, volumeDbfs } = audioUtils.calculateRmsDbfs(pcm);
            const step = Math.floor(pcm.length / wfPoints) || 1;
            const samples = new Array(wfPoints);
            for (let i = 0; i < wfPoints; i++) {
                samples[i] = pcm[i * step] || 0;
            }
            this.io.emit("call:audio:rx", {
                callId,
                seq: rxAudioPackets,
                rms,
                volumeDb: volumeDbfs,
                samples,
                rawPcm: Array.from(pcm),
            });
        });

        listen("audio_out", (pcm) => {
            txAudioPackets++;
            const { volumeDbfs } = audioUtils.calculateRmsDbfs(pcm);
            this.io.emit("call:audio:tx:echo", {
                callId,
                seq: txAudioPackets,
                volumeDb: volumeDbfs,
            });
        });

        listen("video", (frameData) => {
            rxVideoFrames++;
            let buf = frameData?.frameBuffer || frameData?.buffer || frameData;
            if (buf && buf.buffer && buf.byteOffset !== undefined) {
                buf = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
            } else if (!Buffer.isBuffer(buf)) {
                buf = Buffer.from(buf);
            }
            this.io.emit("call:video:rx", {
                callId,
                seq: rxVideoFrames,
                width: frameData?.width || 320,
                height: frameData?.height || 240,
                format: frameData?.format ?? 0,
                frame: buf,
            });
        });

        listen("video_out", ({ width, height } = {}) => {
            txVideoFrames++;
            this.io.emit("call:video:tx:count", {
                totalTxVideoFrames: txVideoFrames,
                width,
                height,
            });
        });

        listen("video:state", (vState) => {
            const nextIsVideo = Boolean(vState?.isVideo);
            if (this.currentCall) this.currentCall.isVideo = nextIsVideo;
            this.io.emit("call:video:state", { callId, ...vState, isVideo: nextIsVideo });
        });

        listen("video:upgrade_request", (reqInfo) => {
            this.io.emit("call:video:upgrade_request", { callId, from: target, ...reqInfo });
        });

        listen("video:upgrade_cancelled", (info) => {
            this.io.emit("call:video:upgrade_cancelled", { callId, ...info });
        });

        listen("video:upgrade_rejected", (info) => {
            this.io.emit("call:video:upgrade_rejected", { callId, ...info });
        });

        listen("screenshare:started", (info = {}) => {
            this.isSharingScreen = true;
            this.activeScreenMonitor = info.monitor || null;
            if (this.currentCall) {
                this.currentCall.isSharingScreen = true;
                this.currentCall.activeScreenMonitor = this.activeScreenMonitor;
                this.currentCall.isVideo = true;
            }
            this.io.emit("call:screenshare:status", { active: true, ...info });
        });

        listen("screenshare:switched", (info = {}) => {
            this.activeScreenMonitor = info.monitor || null;
            if (this.currentCall) this.currentCall.activeScreenMonitor = this.activeScreenMonitor;
        });

        listen("screenshare:stopped", () => {
            this.isSharingScreen = false;
            this.activeScreenMonitor = null;
            if (this.currentCall) {
                this.currentCall.isSharingScreen = false;
                this.currentCall.activeScreenMonitor = null;
            }
            this.io.emit("call:screenshare:status", { active: false, monitor: null });
        });

        listen("screenshare:error", (err) => {
            this.io.emit("call:screenshare:error", { message: err?.message || String(err) });
        });

        listen("speaking", (vad) => this.io.emit("call:vad", { speaking: true, ...vad }));
        listen("silence", (vad) => this.io.emit("call:vad", { speaking: false, ...vad }));

        listen("stats", (metrics) => {
            this.io.emit("call:stats", {
                ...metrics,
                totalRxAudioPackets: rxAudioPackets,
                totalTxAudioPackets: txAudioPackets,
                totalRxVideoFrames: rxVideoFrames,
                totalTxVideoFrames: txVideoFrames,
                isScreenSharing: this.isSharingScreen,
                isRecording: Boolean(this.currentRecordingFile),
            });
        });

        listen("ended", (reason, callSummary) => {
            const summary = callSummary || (typeof call.getSummary === "function" ? call.getSummary(reason) : null);
            const recPath = summary?.recordingPath || this.currentRecordingFile;
            const entry = {
                callId,
                target,
                direction,
                isVideo: Boolean(summary?.isVideo ?? this.currentCall?.isVideo ?? isVideo),
                reason: reason || "normal",
                totalDuration: summary?.totalDuration ?? Math.round((Date.now() - startTime) / 1000),
                talkDuration: summary?.talkDuration ?? (this.currentCall?.connectedTime ? Math.round((Date.now() - this.currentCall.connectedTime) / 1000) : 0),
                packetsReceived: summary?.packetsReceived ?? rxAudioPackets,
                packetsSent: summary?.packetsSent ?? txAudioPackets,
                videoFramesReceived: summary?.videoFramesReceived ?? rxVideoFrames,
                videoFramesSent: summary?.videoFramesSent ?? txVideoFrames,
                recordingUrl: recPath ? `${this.options.recordingsUrlPrefix}/${path.basename(recPath)}` : null,
                timestamp: new Date().toLocaleTimeString("pt-BR"),
            };
            this.recentCalls.unshift(entry);
            if (this.recentCalls.length > this.options.maxHistory) {
                this.recentCalls.pop();
            }
            this.io.emit("call:ended", entry);
            this.cleanupActiveCall(reason);
        });
    }

    _detachCallListeners() {
        for (const fn of this._callCleanups) {
            try { fn(); } catch {}
        }
        this._callCleanups = [];
    }

    cleanupActiveCall(reason) {
        const prevCallId = this.currentCall?.callId || null;
        const inst = this.currentCall?.instance;
        this._detachCallListeners();
        this.currentCall = null;
        this.isSharingScreen = false;
        this.activeScreenMonitor = null;
        this.currentRecordingFile = null;

        if (inst) {
            try { inst.stopScreenShare?.(); } catch {}
            try { inst.stopRecording?.(); } catch {}
        }
        if (prevCallId) {
            this.io.emit("call:state", { callId: prevCallId, state: "idle", reason });
        }
    }

    _serializeActiveCall() {
        if (!this.currentCall) return null;
        return {
            callId: this.currentCall.callId,
            target: this.currentCall.target,
            state: this.currentCall.state,
            isVideo: Boolean(this.currentCall.isVideo),
            direction: this.currentCall.direction,
            startTime: this.currentCall.startTime,
            connectedTime: this.currentCall.connectedTime,
            isSharingScreen: this.isSharingScreen,
            activeScreenMonitor: this.activeScreenMonitor,
            isRecording: Boolean(this.currentRecordingFile),
        };
    }

    /**
     * Returns a REST-friendly status snapshot.
     */
    getStatus() {
        return {
            connectionState: this.connectionState,
            me: this.me,
            autoAnswerBot: this.autoAnswerBot,
            activeCall: this._serializeActiveCall(),
            recentCalls: this.recentCalls.slice(0, 10),
        };
    }

    getRecentCalls(limit = 50) {
        return this.recentCalls.slice(0, limit);
    }

    _handleClientSocket(socket) {
        if (this.destroyed || !socket) return;
        this._connectedSockets.add(socket);

        // Rehydrate client state immediately on connection
        socket.emit("wa:connection", {
            state: this.connectionState,
            me: this.me,
            qr: this.qrDataUrl || this.qr,
            rawQr: this.qr,
        });
        socket.emit("bot:status", { autoAnswerBot: this.autoAnswerBot });
        if (this.currentCall) {
            socket.emit("call:state", this._serializeActiveCall());
            if (this.isSharingScreen) {
                socket.emit("call:screenshare:status", {
                    active: true,
                    monitor: this.activeScreenMonitor,
                });
            }
        }

        const handlers = {
            "call:audio:tx": ({ callId, pcm } = {}) => {
                if (this.currentCall && this.currentCall.callId === callId && pcm?.length) {
                    try { this.currentCall.instance.pushAudio(new Float32Array(pcm)); } catch {}
                }
            },
            "call:video:tx": ({ callId, width, height, orientation, frame } = {}) => {
                if (this.currentCall && this.currentCall.callId === callId && frame && !this.isSharingScreen) {
                    try {
                        const buf = Buffer.isBuffer(frame) ? frame : Buffer.from(frame);
                        const orient = Math.trunc(Number(orientation) || 0);
                        this.currentCall.instance.pushVideo(buf, width || 320, height || 240, orient);
                    } catch {}
                }
            },
            "call:video:toggle": (payload = {}) => {
                try { this.currentCall?.instance?.toggleVideo?.(payload?.enabled); } catch (err) {
                    this._log(`Failed to toggle video: ${err.message}`, "error");
                }
            },
            "call:video:mute": (payload = {}) => {
                try {
                    if (payload?.muted) this.currentCall?.instance?.pauseVideo?.();
                    else this.currentCall?.instance?.resumeVideo?.();
                } catch {}
            },
            "call:video:accept-upgrade": (payload = {}) => {
                try { this.currentCall?.instance?.acceptVideoUpgrade?.(payload?.peerJid); } catch {}
            },
            "call:video:reject-upgrade": () => {
                try { this.currentCall?.instance?.rejectVideoUpgrade?.(); } catch {}
            },
            "call:screenshare:toggle": (payload = {}) => {
                const inst = this.currentCall?.instance;
                if (!inst) return;
                try {
                    if (inst.isSharingScreen) {
                        inst.stopScreenShare();
                    } else {
                        inst.startScreenShare({
                            fps: payload?.fps || 15,
                            width: payload?.width || 768,
                            height: payload?.height || 432,
                            monitorIndex: payload?.monitorIndex,
                            monitor: payload?.monitor,
                            allMonitors: Boolean(payload?.allMonitors),
                        });
                    }
                } catch (err) {
                    this._log(`Screen share toggle error: ${err.message}`, "error");
                }
            },
            "call:screenshare:switch": (payload = {}) => {
                const inst = this.currentCall?.instance;
                if (!inst) return;
                try {
                    const target = payload?.monitor || payload?.monitorIndex;
                    if (inst.isSharingScreen) {
                        inst.switchScreenMonitor(target, {
                            fps: payload?.fps || 15,
                            width: payload?.width || 768,
                            height: payload?.height || 432,
                        });
                    } else {
                        inst.startScreenShare({
                            fps: payload?.fps || 15,
                            width: payload?.width || 768,
                            height: payload?.height || 432,
                            monitorIndex: payload?.monitorIndex,
                            monitor: payload?.monitor,
                        });
                    }
                } catch (err) {
                    this._log(`Screen monitor switch error: ${err.message}`, "error");
                }
            },
            "call:record:toggle": async () => {
                const inst = this.currentCall?.instance;
                if (!inst || !this.options.recordingsDir) return;
                try {
                    if (this.currentRecordingFile) {
                        inst.stopRecording();
                        const saved = this.currentRecordingFile;
                        this.currentRecordingFile = null;
                        if (this.currentCall) this.currentCall.isRecording = false;
                        this.io.emit("call:record:status", {
                            recording: false,
                            url: `${this.options.recordingsUrlPrefix}/${path.basename(saved)}`,
                        });
                    } else {
                        if (!fs.existsSync(this.options.recordingsDir)) {
                            fs.mkdirSync(this.options.recordingsDir, { recursive: true });
                        }
                        const fileName = `rec_${Date.now()}_${String(this.currentCall.callId).slice(0, 8)}.wav`;
                        const filePath = path.join(this.options.recordingsDir, fileName);
                        await inst.recordToFile(filePath, { source: "both" });
                        this.currentRecordingFile = filePath;
                        if (this.currentCall) this.currentCall.isRecording = true;
                        this.io.emit("call:record:status", { recording: true, fileName });
                    }
                } catch (err) {
                    this._log(`Recording toggle error: ${err.message}`, "error");
                }
            },
            "call:dial": async ({ target, isVideo } = {}) => {
                try { await this.dial(target, { isVideo }); } catch (err) {
                    this._log(`Dial error: ${err.message}`, "error");
                }
            },
            "call:accept": async ({ callId, from, isVideo, audioOnly } = {}) => {
                try { await this.acceptCall(callId, from, { isVideo, audioOnly }); } catch (err) {
                    this._log(`Accept error: ${err.message}`, "error");
                }
            },
            "call:reject": async ({ callId, from, reason } = {}) => {
                try { await this.rejectCall(callId, from, reason); } catch (err) {
                    this._log(`Reject error: ${err.message}`, "error");
                }
            },
            "call:hangup": async () => {
                try { await this.hangup("local_hangup"); } catch (err) {
                    this._log(`Hangup error: ${err.message}`, "error");
                }
            },
            "bot:toggle": () => {
                this.autoAnswerBot = !this.autoAnswerBot;
                this.io.emit("bot:status", { autoAnswerBot: this.autoAnswerBot });
            },
        };

        for (const [ev, fn] of Object.entries(handlers)) {
            socket.on(ev, fn);
        }

        const cleanupSocket = () => {
            this._connectedSockets.delete(socket);
            for (const [ev, fn] of Object.entries(handlers)) {
                socket.off?.(ev, fn);
            }
        };
        socket._waBridgeCleanup = cleanupSocket;
        socket.once?.("disconnect", cleanupSocket);
    }

    /**
     * Detaches all listeners from source, active call, and connected sockets.
     */
    destroy() {
        if (this.destroyed) return;
        this.destroyed = true;
        this.io.off?.("connection", this._ioConnectionHandler);
        for (const sock of Array.from(this._connectedSockets)) {
            try { sock._waBridgeCleanup?.(); } catch {}
        }
        this._connectedSockets.clear();
        this._detachCallListeners();
        this._detachSource();
        this.removeAllListeners();
    }
}

function createVoipRealtimeBridge(source, io, options = {}) {
    return new VoipRealtimeBridge(source, io, options);
}

exports.VoipRealtimeBridge = VoipRealtimeBridge;
exports.createVoipRealtimeBridge = createVoipRealtimeBridge;
exports.default = VoipRealtimeBridge;
