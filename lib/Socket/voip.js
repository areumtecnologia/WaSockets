"use strict";

Object.defineProperty(exports, "__esModule", { value: true });

/**
 * VoIP Socket Mixin for WaSockets
 * Extends the unified 'sock' instance with direct WebAssembly WhatsApp calling
 */
const makeVoipSocket = (config, baseSocket) => {
    let voipEngine = null;
    let enginePromise = null;
    let socketEnded = false;
    let idleTimer = null;

    const voipDisabled = config.voip === false;
    const voipCfgObj = config.voip && typeof config.voip === "object" ? config.voip : {};
    const shouldAutoInit = !voipDisabled && voipCfgObj.autoInit === true;
    const idleDestroyMs = voipCfgObj.idleDestroyMs !== undefined
        ? Number(voipCfgObj.idleDestroyMs)
        : (shouldAutoInit ? 0 : 120_000);

    // Lightweight pre-boot buffers (0 WASM threads / 0 CPU while idle)
    const pendingCallStanzas = [];
    const cachedOfferNodes = new Map();
    const emittedOfferIds = new Set();

    const pruneStaleStanzas = () => {
        const cutoff = Date.now() - 60_000;
        while (pendingCallStanzas.length > 0 && pendingCallStanzas[0].ts < cutoff) {
            pendingCallStanzas.shift();
        }
        if (pendingCallStanzas.length > 50) {
            pendingCallStanzas.splice(0, pendingCallStanzas.length - 50);
        }
    };

    const clearIdleTimer = () => {
        if (idleTimer) {
            clearTimeout(idleTimer);
            idleTimer = null;
        }
    };

    const destroyEngine = () => {
        clearIdleTimer();
        const eng = voipEngine;
        voipEngine = null;
        enginePromise = null;
        if (eng) {
            try {
                eng.destroy?.();
            } catch {}
        }
    };

    const scheduleIdleDestroy = () => {
        clearIdleTimer();
        if (!idleDestroyMs || idleDestroyMs <= 0) return;
        idleTimer = setTimeout(() => {
            idleTimer = null;
            if (voipEngine && !voipEngine.activeCall) {
                destroyEngine();
            }
        }, idleDestroyMs);
        if (typeof idleTimer.unref === "function") {
            idleTimer.unref();
        }
    };

    const attachCallCleanup = (call) => {
        if (call && typeof call.once === "function") {
            call.once("ended", () => scheduleIdleDestroy());
        }
        return call;
    };

    const getVoipEngine = async () => {
        if (voipDisabled) {
            throw new Error("VoIP engine is disabled (voip: false). Enable it in socket/client options to place or answer calls.");
        }
        if (socketEnded) {
            throw new Error("Cannot initialize VoIP engine on a closed socket.");
        }
        clearIdleTimer();
        if (voipEngine) return voipEngine;
        if (enginePromise) return enginePromise;

        enginePromise = (async () => {
            try {
                const { VoipEngine } = await import("../VoIP/engine/index.mjs");
                const voipOptions = {
                    ...voipCfgObj,
                    cachedOfferNodes,
                    pendingCallStanzas,
                    emittedOfferIds,
                };
                if (!voipOptions.logger && config.logger) {
                    voipOptions.logger = config.logger;
                }
                const engine = new VoipEngine(baseSocket, voipOptions);
                await engine.init();
                if (socketEnded) {
                    try { engine.destroy?.(); } catch {}
                    throw new Error("Socket closed while initializing VoIP engine.");
                }
                voipEngine = engine;
                return engine;
            } catch (err) {
                enginePromise = null;
                throw err;
            }
        })();

        return enginePromise;
    };

    // Lightweight inbound call listener so `call.received` fires immediately (0ms)
    // and raw <offer>/<transport>/<relaylatency> stanzas are buffered while WASM boots lazily.
    let prebootWsCallHandler = null;
    let prebootEvCallHandler = null;

    if (!voipDisabled) {
        if (baseSocket.ws && typeof baseSocket.ws.on === "function") {
            prebootWsCallHandler = (node) => {
                if (voipEngine) return; // VoipEngine's own listener is active
                pruneStaleStanzas();
                pendingCallStanzas.push({ ts: Date.now(), node });
                const children = Array.isArray(node?.content) ? node.content : [];
                const offerChild = children.find((c) => c?.tag === "offer");
                const offerId = offerChild?.attrs?.["call-id"] || offerChild?.attrs?.call_id;
                if (offerId) {
                    cachedOfferNodes.set(String(offerId), node);
                    cachedOfferNodes.set(String(offerId).toLowerCase(), node);
                    const timer = setTimeout(() => {
                        cachedOfferNodes.delete(String(offerId));
                        cachedOfferNodes.delete(String(offerId).toLowerCase());
                    }, 60_000);
                    if (typeof timer.unref === "function") timer.unref();
                }
            };
            baseSocket.ws.on("CB:call", prebootWsCallHandler);
        }

        const detectVideoNode = (n) => {
            if (!n || typeof n !== "object") return false;
            if (n.tag === "video") return true;
            const a = n.attrs || {};
            if (a.video === "1" || a.video === "true" || a.type === "video" || a["call-type"] === "video" || a.media === "video") {
                return true;
            }
            if (Array.isArray(n.content)) {
                return n.content.some(detectVideoNode);
            }
            return false;
        };

        if (baseSocket.ev && typeof baseSocket.ev.on === "function") {
            prebootEvCallHandler = (calls) => {
                if (voipEngine || !Array.isArray(calls)) return;
                for (const c of calls) {
                    if (!c || c.status !== "offer" || !c.id) continue;
                    const normId = String(c.id).toLowerCase();
                    if (emittedOfferIds.has(normId)) continue;
                    emittedOfferIds.add(normId);
                    const expire = setTimeout(() => emittedOfferIds.delete(normId), 60_000);
                    if (typeof expire.unref === "function") expire.unref();

                    if (c.rawNode) {
                        cachedOfferNodes.set(String(c.id), c.rawNode);
                        cachedOfferNodes.set(normId, c.rawNode);
                    }
                    const offerIsVideo = Boolean(c.isVideo || detectVideoNode(c.infoNode) || detectVideoNode(c.rawNode) || detectVideoNode(cachedOfferNodes.get(normId)));

                    // Pre-warm WASM in background on incoming offer so acceptCall() is instant
                    if (voipCfgObj.prewarmOnOffer !== false) {
                        getVoipEngine().then(() => {
                            if (voipEngine && !voipEngine.activeCall) {
                                scheduleIdleDestroy();
                            }
                        }).catch(() => {});
                    }

                    const incomingCall = {
                        id: c.id,
                        callId: c.id,
                        from: c.from,
                        chatId: c.chatId,
                        isVideo: offerIsVideo,
                        isGroup: Boolean(c.isGroup),
                        date: c.date || new Date(),
                        rawNode: c.rawNode,
                        accept: async (opts = {}) => {
                            const engine = await getVoipEngine();
                            const activeCall = await engine.acceptCall(c.id, c.from, {
                                rawNode: c.rawNode,
                                ...opts,
                                isVideo: opts.isVideo !== undefined ? Boolean(opts.isVideo) : offerIsVideo,
                            });
                            return attachCallCleanup(activeCall);
                        },
                        reject: async (reason = 0) => {
                            if (voipEngine) {
                                const res = await voipEngine.rejectCall(c.id, c.from, reason);
                                scheduleIdleDestroy();
                                return res;
                            }
                            if (nativeRejectCall) {
                                return nativeRejectCall(c.id, c.from, String(reason ?? "0"));
                            }
                            const engine = await getVoipEngine();
                            return engine.rejectCall(c.id, c.from, reason);
                        },
                    };
                    try {
                        baseSocket.ev.emit("call.received", incomingCall);
                    } catch {}
                }
            };
            baseSocket.ev.on("call", prebootEvCallHandler);
        }
    }

    // Only auto-init eagerly when explicitly requested (voip: { autoInit: true }).
    // Otherwise initialize lazily on demand when placing/receiving a call.
    if (shouldAutoInit) {
        getVoipEngine().catch(err => {
            config.logger?.warn?.({ err: err?.message }, "Failed to eagerly auto-init VoIP engine");
        });
    }

    // Intercept socket end to clean up VoIP worker threads cleanly
    const originalEnd = baseSocket.end ? baseSocket.end.bind(baseSocket) : undefined;
    const nativeRejectCall = typeof baseSocket.rejectCall === "function"
        ? baseSocket.rejectCall.bind(baseSocket)
        : undefined;

    baseSocket.end = (error) => {
        socketEnded = true;
        if (prebootWsCallHandler && baseSocket.ws?.off) {
            baseSocket.ws.off("CB:call", prebootWsCallHandler);
            prebootWsCallHandler = null;
        }
        if (prebootEvCallHandler && baseSocket.ev?.off) {
            baseSocket.ev.off("call", prebootEvCallHandler);
            prebootEvCallHandler = null;
        }
        pendingCallStanzas.length = 0;
        cachedOfferNodes.clear();
        emittedOfferIds.clear();
        destroyEngine();
        return originalEnd ? originalEnd(error) : undefined;
    };

    return {
        ...baseSocket,

        /**
         * Place an outbound WhatsApp VoIP call (voice or video)
         * @param phoneNumber Destination phone number or JID
         * @param options Call options (durationMs, isVideo, audioSource)
         * @returns ActiveCall instance
         */
        call: async (phoneNumber, options = {}) => {
            const engine = await getVoipEngine();
            const activeCall = await engine.startCall(phoneNumber, options);
            return attachCallCleanup(activeCall);
        },

        /**
         * Place an outbound WhatsApp video call
         * @param phoneNumber Destination phone number or JID
         * @param options Call options
         * @returns ActiveCall instance
         */
        callVideo: async (phoneNumber, options = {}) => {
            const engine = await getVoipEngine();
            const activeCall = await engine.startCall(phoneNumber, { ...options, isVideo: true });
            return attachCallCleanup(activeCall);
        },

        /**
         * Currently active call on this socket, or null if idle
         */
        get activeCall() {
            return voipEngine?.activeCall || null;
        },

        /**
         * Clears any active call state to allow a new call
         */
        clearActiveCall: () => {
            voipEngine?.clearActiveCall?.();
            scheduleIdleDestroy();
        },

        /**
         * Accept an incoming WhatsApp call (voice or video) via WebAssembly VoIP stack
         * @param callId Unique Call ID from offer
         * @param from Caller JID or phone number
         * @param options Call options (isVideo, audioSource)
         * @returns ActiveCall instance
         */
        acceptCall: async (callId, from, options = {}) => {
            const engine = await getVoipEngine();
            const activeCall = await engine.acceptCall(callId, from, options);
            return attachCallCleanup(activeCall);
        },

        /**
         * Answer an incoming call (alias for acceptCall)
         */
        answerCall: async (callId, from, options = {}) => {
            const engine = await getVoipEngine();
            const activeCall = await engine.acceptCall(callId, from, options);
            return attachCallCleanup(activeCall);
        },

        /**
         * Reject an incoming call (uses lightweight native XMPP stanza when WASM is not active)
         */
        rejectCall: async (callId, from, reason = 0) => {
            if (voipEngine) {
                const res = await voipEngine.rejectCall(callId, from, reason);
                scheduleIdleDestroy();
                return res;
            }
            if (nativeRejectCall) {
                return nativeRejectCall(callId, from, String(reason ?? "0"));
            }
            const engine = await getVoipEngine();
            return engine.rejectCall(callId, from, reason);
        },

        /**
         * Low-level VoIP engine controller
         */
        voip: {
            getEngine: getVoipEngine,
            destroy: destroyEngine,
            listScreens: async (forceRefresh = false) => {
                const { listScreens } = await import("../VoIP/engine/index.mjs");
                return listScreens(forceRefresh);
            }
        }
    };
};

exports.makeVoipSocket = makeVoipSocket;

