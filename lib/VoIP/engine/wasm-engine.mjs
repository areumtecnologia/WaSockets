var _a;
/**
 * WhatsApp VoIP WASM engine.
 *
 * Loads the WhatsApp Web VoIP WASM stack inside a Node.js `vm.Context`,
 * spawns a 20-thread `worker_threads` pool to mirror the browser's pthread
 * model, and exposes a callback-based JS bridge. Audio-only (no video).
 *
 * @author ShellTear
 */
import * as vm from "node:vm";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomFillSync } from "node:crypto";
import { Worker } from "node:worker_threads";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { createVoipLogger } from "./logger.mjs";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CALL_WASM_AB_PROPS_JSON = process.env.CALL_WASM_AB_PROPS_JSON ?? "";
const DEFAULT_PTHREAD_POOL_SIZE = Math.min(20, Math.max(8, Number(process.env.CALL_WASM_PTHREAD_POOL_SIZE) || 20));
const WORKER_LOAD_BATCH_SIZE = 4;
const _wasmAssetCache = new Map();
const getCachedWasmAssets = (wasmPath, resourcesPath, loaderCodeOverride, workerModulesCodeOverride) => {
    const cacheKey = `${wasmPath}|${resourcesPath}`;
    let entry = _wasmAssetCache.get(cacheKey);
    if (!entry) {
        const loaderFile = path.join(resourcesPath, "assets", "wasm", "loader.js");
        const workerFile = path.join(resourcesPath, "assets", "wasm", "worker-modules.js");
        const diskWorkerCode = fs.existsSync(workerFile) ? fs.readFileSync(workerFile, "utf8") : "";
        const workerBundleHasLoader = typeof diskWorkerCode === "string" && /WAWebVoipWebWasmLoader/.test(diskWorkerCode);
        const diskLoaderCode = workerBundleHasLoader ? "" : (fs.existsSync(loaderFile) ? fs.readFileSync(loaderFile, "utf8") : "");
        const wasmBuffer = fs.existsSync(wasmPath) ? fs.readFileSync(wasmPath) : null;
        entry = {
            wasmBuffer,
            wasmModulePromise: wasmBuffer ? WebAssembly.compile(wasmBuffer) : null,
            diskWorkerCode,
            diskLoaderCode,
        };
        _wasmAssetCache.set(cacheKey, entry);
    }
    const workerModulesCode = workerModulesCodeOverride ?? entry.diskWorkerCode;
    const workerHasLoader = typeof workerModulesCode === "string" && /WAWebVoipWebWasmLoader/.test(workerModulesCode);
    const loaderCode = loaderCodeOverride ?? (workerHasLoader ? "" : entry.diskLoaderCode);
    return {
        wasmBuffer: entry.wasmBuffer,
        wasmModulePromise: entry.wasmModulePromise,
        workerModulesCode,
        loaderCode,
    };
};
const VOIP_READY_TIMEOUT_MS = 5_000;
const parseJsonObjectEnv = (raw) => {
    if (!raw)
        return {};
    try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
            return parsed;
    }
    catch { }
    return {};
};
const toByteArray = (input) => {
    if (!input)
        return new Uint8Array(0);
    if (input instanceof Uint8Array)
        return input;
    if (typeof input === "string")
        return new TextEncoder().encode(input);
    if (ArrayBuffer.isView(input))
        return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    if (input instanceof ArrayBuffer)
        return new Uint8Array(input);
    if (typeof input === "object" && typeof input.length === "number") {
        const arr = new Uint8Array(input.length);
        for (let i = 0; i < input.length; i += 1)
            arr[i] = input[i] ?? 0;
        return arr;
    }
    return new Uint8Array(0);
};
const filterWorkerStderr = (chunk) => {
    const line = chunk.toString().trim();
    if (line && !line.startsWith("voip:") && !line.startsWith("still waiting")) {
        process.stderr.write(chunk);
    }
};
const resolveWorkerScriptPath = () => {
    const compiled = path.join(__dirname, "worker-bootstrap.mjs");
    return fs.existsSync(compiled) ? compiled : path.join(__dirname, "worker-bootstrap.mts");
};
class NodeWorkerMessagePort {
    #listeners = new Map();
    #worker;
    fullyConnected;
    name;
    workerID = 0;
    pthread_ptr = 0;
    constructor(worker, name = "WAWebVoipWebWasmWorker") {
        this.#worker = worker;
        this.name = name;
        this.fullyConnected = new Promise((resolve) => {
            const loadedHandler = (msg) => {
                if (msg && msg.cmd === "loaded") {
                    this.workerID = msg.workerID ?? 0;
                    resolve(this);
                }
            };
            this.addMessageListener("cmd", loadedHandler);
        });
        if (typeof worker.on === "function") {
            worker.on("message", (data) => this.#handleMessage(data));
            worker.on("error", () => { });
        }
        else if (typeof worker.addEventListener === "function") {
            worker.addEventListener("message", (ev) => this.#handleMessage(ev?.data ?? ev));
        }
    }
    postMessage = (msg, transferList) => {
        const out = msg && typeof msg === "object" && msg.cmd && !msg.type ? { ...msg, type: "cmd" } : msg;
        this.#worker.postMessage(out, transferList);
    };
    addMessageListener = (type, handler) => {
        let set = this.#listeners.get(type);
        if (!set) {
            set = new Set();
            this.#listeners.set(type, set);
        }
        set.add(handler);
        return handler;
    };
    removeMessageListener = (type, handler) => this.#listeners.get(type)?.delete(handler) ?? false;
    removeAllMessageListeners = (type) => {
        if (type)
            this.#listeners.get(type)?.clear();
        else
            this.#listeners.clear();
    };
    terminate = () => { this.#worker.terminate(); };
    close = () => { };
    isWrappingVirtualMessagePort = () => false;
    getWorker = () => this.#worker;
    #handleMessage = (data) => {
        if (!data || typeof data !== "object")
            return;
        if (data.type === "callback" || data.type === "waWasmWorkerCompatibleCallback") {
            let callbackName;
            let callbackArgs;
            if (data.__name) {
                callbackName = data.__name;
                callbackArgs = {};
                for (const key in data) {
                    if (key !== "type" && key !== "__name" && key !== "prototype" && key !== "args" && !key.startsWith("__")) {
                        callbackArgs[key] = data[key];
                    }
                }
            }
            else if (data.name) {
                callbackName = data.name;
                callbackArgs = data.args ?? {};
            }
            else if (data.payload?.name) {
                callbackName = data.payload.name;
                callbackArgs = data.payload.args ?? {};
            }
            else {
                return;
            }
            if (callbackName === "onSignalingXmpp" &&
                (!callbackArgs || Object.keys(callbackArgs).length === 0)) {
                callbackArgs = {
                    peerJid: data.peerJid, callId: data.callId, xmlPayload: data.xmlPayload,
                };
            }
            let listenerData = callbackArgs;
            if (!callbackArgs || Object.keys(callbackArgs).length === 0 ||
                (Object.keys(callbackArgs).length === 1 && callbackArgs.prototype)) {
                listenerData = {};
                for (const key in data) {
                    if (key !== "type" && key !== "__name" && key !== "prototype" && key !== "args" && !key.startsWith("__")) {
                        listenerData[key] = data[key];
                    }
                }
            }
            else if (callbackName === "sendDataToRelay") {
                listenerData = { ...callbackArgs };
                if (data.data !== undefined)
                    listenerData.data = data.data;
                if (data.len !== undefined)
                    listenerData.len = data.len;
                if (data.ip !== undefined)
                    listenerData.ip = data.ip;
                if (data.port !== undefined)
                    listenerData.port = data.port;
            }
            else if (callbackName === "onCallEvent") {
                listenerData = { ...callbackArgs };
                if (data.eventType !== undefined)
                    listenerData.eventType = data.eventType;
                if (data.userData !== undefined)
                    listenerData.userData = data.userData;
                if (data.eventDataJson !== undefined)
                    listenerData.eventDataJson = data.eventDataJson;
            }
            WasmEngine.notifyGlobalCallbackListeners(callbackName, listenerData);
            return;
        }
        const dispatch = (key) => {
            if (!key)
                return;
            for (const handler of this.#listeners.get(key) ?? []) {
                try {
                    handler(data);
                }
                catch { }
            }
        };
        dispatch(data.type);
        if (data.cmd !== data.type)
            dispatch(data.cmd);
    };
}
export class WasmEngine {
    static #activeInstance = null;
    static get activeInstance() { return _a.#activeInstance; }
    static #globalCallbackListeners = new Map();
    static #globalCallbacksRegistered = false;
    static registerGlobalCallbackListener = (callbackName, handler) => {
        const key = `callback:${callbackName}`;
        let set = _a.#globalCallbackListeners.get(key);
        if (!set) {
            set = new Set();
            _a.#globalCallbackListeners.set(key, set);
        }
        set.add(handler);
    };
    static notifyGlobalCallbackListeners = (callbackName, data) => {
        const set = _a.#globalCallbackListeners.get(`callback:${callbackName}`);
        if (!set)
            return;
        for (const handler of set) {
            try {
                handler(data);
            }
            catch { }
        }
    };
    #config;
    #instance = null;
    #initialized = false;
    #moduleRegistry = new Map();
    #vmContext = null;
    #unusedWorkers = [];
    #runningWorkers = [];
    #dedicatedWorkers = new Set();
    #pthreads = {};
    #nextWorkerID = 1;
    #wasmModule = null;
    #wasmMemory = null;
    #removeRunDependencyCallback = null;
    #workersLoadedCount = 0;
    #audioPlaybackLoopInterval = null;
    #audioPlaybackBuffer = null;
    #isPlaybackActive = false;
    #voipStackInitialized = false;
    #voipStackInitPromise = null;
    #voipReadyResolver = null;
    #voipReadyPromise = null;
    #workerModulesCode = "";
    #loaderCode = "";
    #poolSize = DEFAULT_PTHREAD_POOL_SIZE;
    #log;
    constructor(config = {}) {
        const basePath = config.resourcesPath
            ? (path.isAbsolute(config.resourcesPath) ? config.resourcesPath : path.resolve(process.cwd(), config.resourcesPath))
            : path.resolve(__dirname, "..");
        const wasmPath = config.wasmPath
            ? (path.isAbsolute(config.wasmPath) ? config.wasmPath : path.resolve(process.cwd(), config.wasmPath))
            : path.join(basePath, "assets", "wasm", "whatsapp.wasm");
        const voipLogger = createVoipLogger(config, "voip-wasm");
        this.#log = voipLogger.log;
        this.#poolSize = Math.min(20, Math.max(8, Number(config.poolSize) || DEFAULT_PTHREAD_POOL_SIZE));
        this.#config = {
            ...config,
            wasmPath,
            resourcesPath: basePath,
            enableLogs: voipLogger.enabled,
            options: {
                heartbeatInterval: 30,
                lobbyTimeout: 1,
                maxParticipantsScreenShare: 32,
                maxGroupSizeLongRingtone: 32,
                ...config.options,
            },
        };
    }
    initialize = async () => {
        if (this.#initialized)
            throw new Error("WasmEngine already initialized");
        const voipStorageDir = "/tmp/voip";
        try {
            if (!fs.existsSync(voipStorageDir))
                fs.mkdirSync(voipStorageDir, { recursive: true });
        }
        catch { }
        const loaderFile = path.join(this.#config.resourcesPath, "assets", "wasm", "loader.js");
        const workerFile = path.join(this.#config.resourcesPath, "assets", "wasm", "worker-modules.js");
        if (!this.#config.wasmBinary && !fs.existsSync(this.#config.wasmPath)) {
            throw new Error(`WASM file not found: ${this.#config.wasmPath}`);
        }
        const cachedAssets = !this.#config.wasmBinary
            ? getCachedWasmAssets(this.#config.wasmPath, this.#config.resourcesPath, this.#config.loaderCode, this.#config.workerModulesCode)
            : null;
        const wasmBuffer = this.#config.wasmBinary
            ? Buffer.from(this.#config.wasmBinary)
            : cachedAssets.wasmBuffer;
        this.#workerModulesCode = cachedAssets ? cachedAssets.workerModulesCode : (this.#config.workerModulesCode ?? (fs.existsSync(workerFile) ? fs.readFileSync(workerFile, "utf8") : ""));
        const workerBundleHasLoader = typeof this.#workerModulesCode === "string" && /WAWebVoipWebWasmLoader/.test(this.#workerModulesCode);
        // Skip the on-disk loader.js if the worker bundle already has a loader —
        // the standalone loader.js is older and would clobber the freshly fetched
        // bindings inside worker-modules.js.
        this.#loaderCode = cachedAssets ? cachedAssets.loaderCode : (this.#config.loaderCode ?? (workerBundleHasLoader ? "" : fs.existsSync(loaderFile) ? fs.readFileSync(loaderFile, "utf8") : ""));
        // loaderCode resolved above
        if (!this.#loaderCode && !this.#workerModulesCode) {
            throw new Error("No loader/worker code available to initialize VoIP");
        }
        const maxPages = Math.min(32768, Math.max(256, Number(this.#config.options?.maxMemoryPages) || 32768));
        const memory = new WebAssembly.Memory({ initial: 256, maximum: maxPages, shared: true });
        this.#wasmMemory = memory;
        this.#wasmModule = cachedAssets?.wasmModulePromise
            ? await cachedAssets.wasmModulePromise
            : await WebAssembly.compile(wasmBuffer);
        this.#vmContext = this.#createVMContext(memory);
        const runModuleCode = (code) => { if (code)
            vm.runInContext(code, this.#vmContext); };
        runModuleCode(this.#workerModulesCode);
        runModuleCode(this.#loaderCode);
        this.#vmContext.WAWebVoipWebWasmWorkerResource = this.#requireModule("WAWebVoipWebWasmWorkerResource");
        const loaderModuleNames = [
            this.#config.loaderModuleName,
            "WAWebVoipWebWasmLoader",
            "WAWebVoipWebWasmLoader.worker",
            "WAWebVoipWebWasmLoader_ProdLab_internal.worker",
            "WAWebVoipWebWasmLoader_ProdLabvideo_internal.worker",
        ].filter((v, i, a) => !!v && a.indexOf(v) === i);
        let wasmLoader = null;
        for (const moduleName of loaderModuleNames) {
            const candidate = this.#requireModule(moduleName);
            if (typeof candidate === "function") {
                wasmLoader = candidate;
                break;
            }
            if (typeof candidate?.default === "function") {
                wasmLoader = candidate.default;
                break;
            }
        }
        if (typeof wasmLoader !== "function") {
            throw new Error(`No compatible WASM loader found. Tried: ${loaderModuleNames.join(", ")}`);
        }
        if (!_a.#globalCallbacksRegistered)
            this.#registerGlobalCallbacks();
        // Only pre-allocate legacy #unusedWorkers when worker-modules.js does NOT bundle its own loader.
        // When workerBundleHasLoader is true, WAWebVoipWebWasmLoader creates its own pthread pool via
        // WorkerBundleResource.createDedicatedWebWorker(), so skipping #initPThreadPool avoids spawning 2x duplicate workers.
        let workersLoadingPromise = Promise.resolve();
        if (!workerBundleHasLoader) {
            await this.#initPThreadPool();
            workersLoadingPromise = this.#loadWasmModuleToAllWorkers();
        }
        const readyPromise = wasmLoader({
            wasmBinary: wasmBuffer,
            wasmMemory: memory,
            pthreadPoolSizeOverride: this.#poolSize,
            locateFile: () => this.#config.wasmPath,
            onRuntimeInitialized: () => { },
        });
        const [instance] = await Promise.all([readyPromise, workersLoadingPromise]);
        this.#instance = instance;
        _a.#activeInstance = this;
        this.#initialized = true;
    };
    initVoipLogging = () => { this.#ensureInitialized(); try { this.#instance.initVoipLogging?.(); } catch {} };
    isInitialized = () => this.#initialized;
    getInstance = () => this.#instance;
    #rawVideoPtr = 0;
    #rawVideoSize = 0;
    #isPushingVideo = false;
    #videoCaptureRunning = false;
    isVideoCaptureRunning = () => this.#videoCaptureRunning;
    resetVideoUplink = () => {
        this.#videoCaptureRunning = false;
        if (this.#instance && this.#rawVideoPtr) {
            try { this.#instance._free(this.#rawVideoPtr); } catch {}
        }
        this.#rawVideoPtr = 0;
        this.#rawVideoSize = 0;
        this.#isPushingVideo = false;

        const allWorkers = [
            ...this.#runningWorkers,
            ...this.#unusedWorkers,
            ...Array.from(this.#dedicatedWorkers),
        ];
        for (const w of allWorkers) {
            try {
                const target = typeof w.getWorker === "function" ? w.getWorker() : w;
                target.postMessage({
                    cmd: "jsWorkerCmd",
                    jsWorkerCmd: "releaseRawVideoFrameBuffer",
                });
            } catch {}
        }
    };
    pushVideoFrame = (frameBuffer, width, height, fps = 15, format = 0, orientation = 0) => {
        if (!this.#videoCaptureRunning)
            return;
        if (!frameBuffer || frameBuffer.length === 0 || width <= 0 || height <= 0)
            return;
        if (!this.#instance || typeof this.#instance.onVideoDataFromJs !== "function")
            return;
        if (this.#isPushingVideo)
            return;

        this.#isPushingVideo = true;
        try {
            const bytes = ArrayBuffer.isView(frameBuffer)
                ? new Uint8Array(frameBuffer.buffer, frameBuffer.byteOffset, frameBuffer.byteLength)
                : new Uint8Array(frameBuffer);
            const heapU8 = this.#instance.GROWABLE_HEAP_U8?.() ?? this.#instance.HEAPU8;
            if (!heapU8) return;

            if (!this.#rawVideoPtr || this.#rawVideoSize < bytes.byteLength) {
                if (this.#rawVideoPtr) {
                    try { this.#instance._free(this.#rawVideoPtr); } catch {}
                }
                this.#rawVideoPtr = Number(this.#instance._malloc(bytes.byteLength)) || 0;
                this.#rawVideoSize = this.#rawVideoPtr ? bytes.byteLength : 0;
            }
            if (!this.#rawVideoPtr) return;

            const orientVal = Math.trunc(Number(orientation) || 0);
            heapU8.set(bytes, this.#rawVideoPtr);
            try {
                this.#instance.onVideoDataFromJs(this.#rawVideoPtr, bytes.byteLength, width, height, fps, format, orientVal);
            } catch {
                try {
                    this.#instance.onVideoDataFromJs(this.#rawVideoPtr, bytes.byteLength, width, height, fps, format);
                } catch {
                    if (this.#rawVideoPtr) {
                        try { this.#instance._free(this.#rawVideoPtr); } catch {}
                        this.#rawVideoPtr = 0;
                        this.#rawVideoSize = 0;
                    }
                }
            }
        } finally {
            this.#isPushingVideo = false;
        }
    };
    destroy = () => {
        this.#videoCaptureRunning = false;
        this.#stopAudioPlaybackLoop();
        if (this.#instance && typeof this.#instance.endCall === "function") {
            try {
                this.#instance.endCall(0, false);
            }
            catch { }
        }
        for (const worker of [...this.#runningWorkers, ...this.#unusedWorkers]) {
            try {
                worker.terminate();
            }
            catch { }
        }
        for (const worker of this.#dedicatedWorkers) {
            try {
                worker.terminate();
            }
            catch { }
        }
        this.#dedicatedWorkers.clear();
        this.#runningWorkers = [];
        this.#unusedWorkers = [];
        this.#instance = null;
        this.#vmContext = null;
        this.#moduleRegistry.clear();
        this.#wasmModule = null;
        this.#wasmMemory = null;
        this.#pthreads = {};
        this.#removeRunDependencyCallback = null;
        if (_a.#activeInstance === this) {
            _a.#activeInstance = null;
        }
        this.#initialized = false;
    };
    initVoipStack = (selfJid, meUserJid, selfLid) => {
        this.#ensureInitialized();
        if (this.#voipStackInitialized || this.#voipStackInitPromise)
            return;
        this.#voipStackInitPromise = new Promise((resolveInit) => {
            this.#voipReadyPromise = new Promise((readyResolve) => {
                this.#voipReadyResolver = () => {
                    this.#voipStackInitialized = true;
                    this.#voipReadyResolver = null;
                    this.#voipReadyPromise = null;
                    readyResolve();
                };
            });
            try {
                this.#applyDefaultAbProps();
                try {
                    this.#instance.initVoipStack(selfJid, meUserJid, selfLid);
                }
                catch (modernErr) {
                    if (modernErr?.name === "BindingError" &&
                        (String(modernErr?.message ?? "").includes("expected 8 args") ||
                            String(modernErr?.message ?? "").includes("takes 8"))) {
                        this.#instance.initVoipStack(selfJid, meUserJid, selfLid, true, 5, 0, 8, 16);
                    }
                    else {
                        throw modernErr;
                    }
                }
                Promise.race([
                    this.#voipReadyPromise,
                    new Promise((r) => setTimeout(() => {
                        this.#voipStackInitialized = true;
                        r();
                    }, VOIP_READY_TIMEOUT_MS)),
                ]).finally(() => {
                    this.#voipStackInitPromise = null;
                    resolveInit();
                });
            }
            catch {
                this.#voipReadyResolver = null;
                this.#voipReadyPromise = null;
                this.#voipStackInitPromise = null;
                resolveInit();
            }
        });
    };
    waitForVoipStackReady = async () => {
        if (this.#voipStackInitialized)
            return;
        if (this.#voipStackInitPromise) {
            await this.#voipStackInitPromise;
        }
        else {
            await new Promise((r) => setTimeout(r, 100));
        }
    };
    isVoipStackReady = () => this.#voipStackInitialized;
    startCall = (options) => {
        this.#ensureInitialized();
        const peers = this.#makeStringList(options.peerList ?? [options.peerJid]);
        const tcToken = this.#createUint8List(options.extraData);
        const isLidCall = options.isLidCall ?? options.peerJid.includes("@lid");
        const isFromDialer = options.isFromDialer ?? false;
        const peerJid = String(options.peerJid);
        try {
            try {
                return this.#instance.startVoipCall(peerJid, peers, options.callId, options.isVideo, options.peerPn, isLidCall, isFromDialer, tcToken);
            }
            catch (error) {
                if (error?.name !== "BindingError")
                    throw error;
                return this.#instance.startVoipCall(peerJid, peers, options.callId, options.isVideo, options.peerPn, isFromDialer, tcToken);
            }
        }
        finally {
            peers?.delete?.();
            tcToken?.delete?.();
        }
    };
    endCall = (reason = 0, sendTerminate = true) => {
        this.#ensureInitialized();
        this.#videoCaptureRunning = false;
        this.#instance.endCall(reason, sendTerminate);
    };
    acceptCall = (isMicEnabled = true, isVideo = false) => {
        this.#ensureInitialized();
        if (typeof this.#instance.acceptCall === "function") {
            const mic = typeof isMicEnabled === "boolean" ? isMicEnabled : true;
            const cam = Boolean(isVideo);
            this.#log.log(`[WasmEngine] Calling Wasm acceptCall(isMicEnabled: ${mic}, isCameraEnabled: ${cam})`);
            return this.#instance.acceptCall(mic, cam);
        }
    };
    rejectCall = (callId, reason = 0) => {
        this.#ensureInitialized();
        if (typeof this.#instance.rejectCallWithEndReason === "function" && typeof reason === "number") {
            return this.#instance.rejectCallWithEndReason(reason);
        }
        if (typeof this.#instance.rejectCall === "function") {
            return this.#instance.rejectCall();
        }
    };
    setMute = (muted) => {
        this.#ensureInitialized();
        return this.#instance.setCallMute(muted);
    };
    setScreenSize = (width, height) => {
        if (!this.#instance || typeof this.#instance.setScreenSize !== "function")
            return -1;
        const w = Math.max(1, Math.trunc(Number(width) || 1080));
        const h = Math.max(1, Math.trunc(Number(height) || 1920));
        this.#log.log(`[WasmEngine] setScreenSize(${w}, ${h})`);
        try {
            return this.#instance.setScreenSize(w, h);
        } catch {
            return -1;
        }
    };
    setVideoMute = (muted) => {
        this.#ensureInitialized();
        this.#log.log(`[WasmEngine] setCallVideoMute(${Boolean(muted)})`);
        return this.#instance.setCallVideoMute?.(Boolean(muted));
    };
    requestVideoUpgrade = () => {
        this.#ensureInitialized();
        this.#log.log(`[WasmEngine] requestVideoUpgrade()`);
        return this.#instance.requestVideoUpgrade?.();
    };
    acceptPeerVideo = (peerJid) => {
        this.#ensureInitialized();
        const raw = String(peerJid ?? "");
        const jid = raw.includes(":") ? raw : (raw.includes("@") ? raw.replace("@", ":0@") : raw);
        this.#log.log(`[WasmEngine] acceptPeerVideo(${jid})`);
        return this.#instance.acceptPeerVideo?.(jid);
    };
    videoStreamPause = () => {
        this.#ensureInitialized();
        this.#log.log(`[WasmEngine] videoStreamPause()`);
        return this.#instance.videoStreamPause?.();
    };
    videoStreamResume = () => {
        this.#ensureInitialized();
        this.#log.log(`[WasmEngine] videoStreamResume()`);
        return this.#instance.videoStreamResume?.();
    };
    broadcastVideoState = () => {
        this.#ensureInitialized();
        this.#log.log(`[WasmEngine] broadcastVideoState()`);
        return this.#instance.broadcastVideoState?.();
    };
    startWasmScreenShare = () => {
        this.#ensureInitialized();
        this.#log.log(`[WasmEngine] startScreenShare()`);
        return this.#instance.startScreenShare?.();
    };
    stopWasmScreenShare = () => {
        this.#ensureInitialized();
        this.#log.log(`[WasmEngine] stopScreenShare()`);
        return this.#instance.stopScreenShare?.();
    };
    setScreenShareCaptureSize = (width, height) => {
        this.#ensureInitialized();
        return this.#instance.setScreenShareCaptureSize?.(Number(width) || 640, Number(height) || 360);
    };
    getCallInfo = () => {
        if (!this.#initialized || !this.#instance) return null;
        try {
            const raw = this.#instance.getCallInfo?.();
            if (!raw) return null;
            return typeof raw === "string" ? JSON.parse(raw) : raw;
        } catch {
            return null;
        }
    };
    updateNetworkMedium = (networkMedium, networkMtu = 0) => {
        this.#ensureInitialized();
        this.#instance.updateNetworkMedium?.(networkMedium, networkMtu);
    };
    handleSignalingOffer = (msg) => {
        this.#ensureInitialized();
        const tcTokenList = this.#createUint8List(msg.tcToken);
        try {
            const rawPeer = String(msg.peerJid ?? "");
            const peerJid = rawPeer.includes(":") ? rawPeer : (rawPeer.includes("@") ? rawPeer.replace("@", ":0@") : rawPeer);
            const rawPlatform = msg.peerPlatform;
            const platformStr = isNaN(Number(rawPlatform)) ? "0" : String(rawPlatform ?? "0");
            this.#instance.handleIncomingSignalingOffer(
                msg.payload,
                platformStr,
                String(msg.peerAppVersion ?? "0"),
                String(msg.epochId ?? "0"),
                String(msg.timestamp ?? "0"),
                msg.isOffline ?? false,
                msg.isOfferNotContact ?? false,
                peerJid,
                tcTokenList
            );
        }
        finally {
            tcTokenList?.delete?.();
        }
    };
    handleSignalingMessage = (msg) => {
        this.#ensureInitialized();
        const tcTokenList = this.#createUint8List(msg.tcToken);
        try {
            const rawPeer = String(msg.peerJid ?? "");
            const peerJid = rawPeer.includes(":") ? rawPeer : (rawPeer.includes("@") ? rawPeer.replace("@", ":0@") : rawPeer);
            const rawPlatform = msg.peerPlatform;
            const platformStr = isNaN(Number(rawPlatform)) ? "0" : String(rawPlatform ?? "0");
            this.#log.log(`[WasmEngine] Calling handleIncomingSignalingMessage: peer=${peerJid} offline=${msg.isOffline} payloadLen=${msg.payload?.length}`);
            this.#instance.handleIncomingSignalingMessage(
                msg.payload,
                platformStr,
                String(msg.peerAppVersion ?? "0"),
                String(msg.epochId ?? "0"),
                String(msg.timestamp ?? "0"),
                msg.isOffline ?? false,
                peerJid,
                tcTokenList
            );
            this.#log.log(`[WasmEngine] handleIncomingSignalingMessage returned successfully`);
        } catch (err) {
            this.#log.error(`[WasmEngine] handleIncomingSignalingMessage error:`, err);
        } finally {
            tcTokenList?.delete?.();
        }
    };
    handleSignalingAck = (msg) => {
        this.#ensureInitialized();
        const options = this.#createUint8List(msg.extraData);
        try {
            this.#instance.handleIncomingSignalingAck(msg.payload, String(msg.ackError ?? "0"), String(msg.msgType ?? ""), msg.peerJid ?? "", options);
        }
        finally {
            options?.delete?.();
        }
    };
    handleSignalingReceipt = (msg) => {
        this.#ensureInitialized();
        const tcTokenList = this.#createUint8List(msg.tcToken);
        try {
            this.#instance.handleIncomingSignalingReceipt?.(msg.payload, msg.peerJid, tcTokenList);
        }
        finally {
            tcTokenList?.delete?.();
        }
    };
    handleOnTransportMessage = (data, ip, port) => {
        this.#ensureInitialized();
        if (typeof this.#instance.handleOnMessageFromHeap === "function") {
            const ptr = this.malloc(data.byteLength);
            if (!ptr)
                return;
            try {
                const heapU8 = this.#instance.GROWABLE_HEAP_U8?.() ?? this.#instance.HEAPU8;
                if (!heapU8)
                    return;
                heapU8.set(data, ptr);
                this.#instance.handleOnMessageFromHeap(ptr, data.byteLength, ip, port);
            }
            finally {
                this.free(ptr);
            }
            return;
        }
        if (typeof this.#instance.handleOnMessage !== "function")
            return;
        const dataList = this.#createUint8List(data);
        try {
            this.#instance.handleOnMessage(dataList, ip, port);
        }
        finally {
            dataList?.delete?.();
        }
    };
    markRelayConnected = (ip, port) => {
        this.#ensureInitialized();
        this.#log.log(`[WasmEngine] markRelayConnected: ${ip}:${port}`);
        try {
            this.#instance.markRelayConnected?.(String(ip), Number(port));
        } catch (err) {
            this.#log.warn(`[WasmEngine] markRelayConnected error:`, err);
        }
    };
    updateIceRtt = (rttMs, relayIp, relayPort) => {
        this.#ensureInitialized();
        this.#instance.updateIceRtt?.(rttMs, relayIp, relayPort);
    };
    sendAudioData = (data, ptr) => {
        this.#ensureInitialized();
        if (!data || data.length === 0 || !ptr)
            return;
        if (typeof this.#instance.onAudioDataFromJs !== "function")
            return;
        try {
            const heapF32 = this.#instance.GROWABLE_HEAP_F32?.() ?? this.#instance.HEAPF32;
            if (!heapF32) {
                this.#log.warn("[WasmEngine] sendAudioData: heapF32 is null!");
                return;
            }
            const index = Math.floor(ptr / 4);
            if (index < 0 || index + data.length > heapF32.length) {
                this.#log.warn("[WasmEngine] sendAudioData out of bounds: ptr=" + ptr + " idx=" + index + " len=" + data.length + " heapLen=" + heapF32.length);
                return;
            }
            heapF32.set(data, index);
            this.#instance.onAudioDataFromJs(ptr, data.length);
        }
        catch (err) {
            this.#log.error("[WasmEngine] sendAudioData exception:", err);
        }
    };
    malloc = (size) => {
        this.#ensureInitialized();
        return this.#instance._malloc(size);
    };
    free = (ptr) => {
        this.#ensureInitialized();
        this.#instance._free(ptr);
    };
    // ─── private ──────────────────────────────────────────────────────────────
    #ensureInitialized = () => {
        if (!this.#initialized || !this.#instance) {
            throw new Error("WasmEngine not initialized. Call initialize() first.");
        }
    };
    #makeStringList = (arr) => {
        const list = new this.#instance.StringList();
        for (const v of arr)
            list.push_back(v);
        return list;
    };
    #createUint8List = (data) => {
        if (!this.#instance?.Uint8List)
            return null;
        const list = new this.#instance.Uint8List();
        if (data)
            data.forEach((byte) => list.push_back(byte));
        return list;
    };
    #startAudioPlaybackLoop = () => {
        if (this.#audioPlaybackLoopInterval)
            return;
        this.#ensureInitialized();
        this.#isPlaybackActive = true;
        if (typeof this.#instance.requestAudioDataFromWasmVoip !== "function")
            return;
        const framesPerChunk = 320;
        const bufferSize = framesPerChunk * 4;
        try {
            const _malloc = this.#instance._malloc ?? this.#instance.malloc;
            if (!_malloc)
                return;
            this.#audioPlaybackBuffer = _malloc(bufferSize);
        }
        catch {
            return;
        }
        if (!this.#audioPlaybackBuffer || this.#audioPlaybackBuffer <= 0)
            return;
        this.#audioPlaybackLoopInterval = setInterval(() => {
            if (!this.#isPlaybackActive || !this.#instance || !this.#initialized) {
                this.#stopAudioPlaybackLoop();
                return;
            }
            try {
                this.#instance.requestAudioDataFromWasmVoip(this.#audioPlaybackBuffer, bufferSize);
                const heapF32 = this.#instance.GROWABLE_HEAP_F32?.();
                if (!heapF32)
                    return;
                const index = Math.floor(this.#audioPlaybackBuffer / 4);
                const numFloats = Math.floor(bufferSize / 4);
                if (index < 0 || index + numFloats > heapF32.length)
                    return;
                const audioData = new Float32Array(heapF32.buffer, heapF32.byteOffset + index * 4, numFloats);
                const hasNonZero = audioData.some((s) => Math.abs(s) > 0.0001);
                if (hasNonZero)
                    this.#config.callbacks?.onAudioPlaybackData?.(audioData);
            }
            catch { }
        }, 16);
    };
    #stopAudioPlaybackLoop = () => {
        this.#isPlaybackActive = false;
        if (this.#audioPlaybackLoopInterval) {
            clearInterval(this.#audioPlaybackLoopInterval);
            this.#audioPlaybackLoopInterval = null;
        }
        if (this.#audioPlaybackBuffer && this.#audioPlaybackBuffer > 0) {
            try {
                this.#instance?._free?.(this.#audioPlaybackBuffer);
            }
            catch { }
            this.#audioPlaybackBuffer = null;
        }
    };
    #applyDefaultAbProps = () => {
        if (!this.#instance)
            return;
        const setInt = typeof this.#instance.setABPropInt === "function"
            ? (k, v) => { this.#instance.setABPropInt(k, v); }
            : null;
        const setBool = typeof this.#instance.setABPropBool === "function"
            ? (k, v) => { this.#instance.setABPropBool(k, v); }
            : null;
        const setString = typeof this.#instance.setABPropString === "function"
            ? (k, v) => { this.#instance.setABPropString(k, v); }
            : null;
        if (!setInt && !setBool && !setString)
            return;
        const opts = this.#config.options ?? {};
        const intProps = {
            heartbeat_interval_s: opts.heartbeatInterval ?? 30,
            lobby_timeout_min: opts.lobbyTimeout ?? 1,
            max_num_participants_for_ss: opts.maxParticipantsScreenShare ?? 32,
            max_group_size_for_long_ringtone: opts.maxGroupSizeLongRingtone ?? 32,
            app_exit_reason_version: 1,
            log_level: opts.logLevel ?? (this.#config.enableLogs ? 3 : 1),
            calling_rust_migration_bitmap: 0,
            calling_rust_migration_incoming_stanza_bitmap: 0,
            default_endpoint_thread_poll_timeout: 0,
            aigc_version: 0,
            call_admin_version: 0,
            vid_stream_pause_resume_jb_reset_threshold_ms: 0,
            // Opus: max bandwidth WB (16 kHz). FB (48 kHz) needs native audio device
            // hooks not available in this JS-only WASM context.
            opus_max_bandwidth: 1103, // OPUS_BANDWIDTH_WIDEBAND
        };
        const boolProps = {
            enable_av_downgrade: opts.enableAvDowngrade ?? true,
            enable_new_user_action_stanza_for_raise_hand_sender: false,
            enable_webcodec_video_encode: false,
            enable_init_bwe_for_group_call: false,
            enable_ring_for_gc_on_offer_expire: false,
            allow_reporting_call_replayer_id: false,
            enable_offer_v2_upgrade: opts.enableOfferV2Upgrade ?? true,
            enable_silent_offer: false,
            voice_ai_conversation_starter_latency_tracking: false,
            enable_waiting_room_logging: false,
            attach_transport_rtx: false,
            ignore_joinable_terminate_on_expired_offer: false,
            enable_passthrough_video_decoder: false,
        };
        for (const [key, value] of Object.entries(intProps)) {
            if (setInt && Number.isFinite(value))
                try {
                    setInt(key, value);
                }
                catch { }
        }
        for (const [key, value] of Object.entries(boolProps)) {
            if (setBool)
                try {
                    setBool(key, value);
                }
                catch { }
        }
        const overrideProps = parseJsonObjectEnv(CALL_WASM_AB_PROPS_JSON);
        for (const [key, value] of Object.entries(overrideProps)) {
            try {
                if (typeof value === "boolean" && setBool)
                    setBool(key, value);
                else if (typeof value === "number" && setInt)
                    setInt(key, value);
                else if (typeof value === "string" && setString)
                    setString(key, value);
            }
            catch { }
        }
    };
    #allocateUnusedWorker = () => {
        const workerScriptPath = resolveWorkerScriptPath();
        if (!fs.existsSync(workerScriptPath))
            return;
        try {
            const worker = new Worker(workerScriptPath, {
                stdout: true, stderr: true,
                workerData: {
                    wasmPath: this.#config.wasmPath,
                    wasmBinary: this.#config.wasmBinary,
                    workerModulesCode: this.#workerModulesCode,
                    loaderCode: this.#loaderCode,
                    loaderModuleName: this.#config.loaderModuleName,
                    resourcesPath: this.#config.resourcesPath,
                    enableLogs: this.#config.enableLogs,
                },
            });
            const port = new NodeWorkerMessagePort(worker, "WAWebVoipWebWasmWorker");
            worker.stdout?.on("data", () => { }); // suppress noisy worker stdout
            worker.unref?.();
            worker.stderr?.on("data", this.#config.enableLogs ? filterWorkerStderr : () => { });
            this.#unusedWorkers.push(port);
        }
        catch { }
    };
    #initPThreadPool = async () => {
        for (let i = 0; i < this.#poolSize; i += 1)
            this.#allocateUnusedWorker();
    };
    #loadWasmModuleToWorker = (worker) => new Promise((resolve) => {
        const loadedHandler = (msg) => {
            if (msg && msg.cmd === "loaded") {
                worker.removeMessageListener("cmd", loadedHandler);
                this.#workersLoadedCount += 1;
                if (this.#workersLoadedCount >= this.#poolSize && this.#removeRunDependencyCallback) {
                    this.#removeRunDependencyCallback("loading-workers");
                }
                resolve();
            }
        };
        worker.addMessageListener("cmd", loadedHandler);
        worker.workerID = this.#nextWorkerID++;
        worker.postMessage({
            cmd: "load", type: "cmd",
            wasmMemory: this.#wasmMemory,
            wasmModule: this.#wasmModule,
            workerID: worker.workerID,
            handlers: [],
        });
    });
    #loadWasmModuleToAllWorkers = async () => {
        this.#workersLoadedCount = 0;
        for (let i = 0; i < this.#unusedWorkers.length; i += WORKER_LOAD_BATCH_SIZE) {
            const batch = this.#unusedWorkers.slice(i, i + WORKER_LOAD_BATCH_SIZE);
            await Promise.all(batch.map((w) => this.#loadWasmModuleToWorker(w)));
            if (i + WORKER_LOAD_BATCH_SIZE < this.#unusedWorkers.length) {
                await new Promise((r) => setImmediate(r));
            }
        }
    };
    #registerGlobalCallbacks = () => {
        const getActiveCallbacks = () => _a.#activeInstance?.#config?.callbacks ?? this.#config.callbacks ?? {};
        const getActiveConfig = () => _a.#activeInstance?.#config ?? this.#config ?? {};

        _a.registerGlobalCallbackListener("loggingCallback", (data) => {
            const config = getActiveConfig();
            const callbacks = getActiveCallbacks();
            const level = data?.level;
            const msg = data?.message ?? "";
            const mapped = level === 1 ? "error" : level === 2 ? "warn" : level === 3 ? "log" : "debug";
            if (callbacks.onLog) {
                callbacks.onLog(mapped, msg);
            } else if (config.enableLogs) {
                (_a.#activeInstance?.#log ?? this.#log)[mapped]?.(`[VoIP-WASM ${mapped}] ${msg}`);
            }
        });

        _a.registerGlobalCallbackListener("initCaptureDriverJS", (data) => {
            getActiveCallbacks().onAudioCaptureInit?.({
                sampleRate: data?.sample_rate ?? data?.sampleRate,
                channels: data?.channels,
                bitsPerSample: data?.bits_per_sample ?? data?.bitsPerSample,
                framesPerChunk: data?.frames_per_chunk ?? data?.framesPerChunk,
            });
        });

        _a.registerGlobalCallbackListener("startCaptureJS", () => getActiveCallbacks().onAudioCaptureStart?.());
        _a.registerGlobalCallbackListener("stopCaptureJS", () => getActiveCallbacks().onAudioCaptureStop?.());

        _a.registerGlobalCallbackListener("initPlaybackDriverJS", (data) => {
            getActiveCallbacks().onAudioPlaybackInit?.({
                sampleRate: data?.sample_rate ?? data?.sampleRate,
                channels: data?.channels,
                bitsPerSample: data?.bits_per_sample ?? data?.bitsPerSample,
                framesPerChunk: data?.frames_per_chunk ?? data?.framesPerChunk,
            });
        });

        _a.registerGlobalCallbackListener("startPlaybackJS", () => {
            getActiveCallbacks().onAudioPlaybackStart?.();
            this.#startAudioPlaybackLoop();
        });

        _a.registerGlobalCallbackListener("stopPlaybackJS", () => {
            this.#stopAudioPlaybackLoop();
            getActiveCallbacks().onAudioPlaybackStop?.();
        });

        _a.registerGlobalCallbackListener("onSignalingXmpp", (data) => {
            const cb = getActiveCallbacks();
            if (!cb.onSignalingXmpp) return;
            const peerJid = data.peerJid ?? data.args?.peerJid;
            const callId = data.callId ?? data.args?.callId;
            let xmlPayload = data.xmlPayload ?? data.args?.xmlPayload;
            if (Array.isArray(xmlPayload))
                xmlPayload = new Uint8Array(xmlPayload);
            else if (xmlPayload && typeof xmlPayload === "object" &&
                !(xmlPayload instanceof Uint8Array) && !Buffer.isBuffer(xmlPayload)) {
                xmlPayload = new Uint8Array(xmlPayload);
            }
            cb.onSignalingXmpp(peerJid, callId, xmlPayload);
        });

        _a.registerGlobalCallbackListener("onCallEvent", (data) => {
            getActiveCallbacks().onCallEvent?.(data.eventType, data.eventDataJson);
        }); 

        _a.registerGlobalCallbackListener("onVideoFrameWasmToJs", (data) => {
            getActiveCallbacks().onVideoFrame?.(data);
        });

        _a.registerGlobalCallbackListener("startVideoCaptureJS", (data) => {
            const inst = _a.#activeInstance ?? this;
            inst.#videoCaptureRunning = true;
            getActiveCallbacks().onVideoCaptureStart?.(data);
        });

        _a.registerGlobalCallbackListener("stopVideoCaptureJS", () => {
            const inst = _a.#activeInstance ?? this;
            inst.#videoCaptureRunning = false;
            getActiveCallbacks().onVideoCaptureStop?.();
        });

        let _relayPktCount = 0;
        let _lastRelayLog = 0;
        _a.registerGlobalCallbackListener("sendDataToRelay", (data) => {
            const cb = getActiveCallbacks();
            let relayData = data.data ?? data.args?.data;
            const ip = data.ip ?? data.args?.ip;
            const portNum = data.port ?? data.args?.port;
            if (relayData instanceof Uint8Array) { /* ok */ }
            else if (Array.isArray(relayData))
                relayData = new Uint8Array(relayData);
            else if (Buffer.isBuffer(relayData))
                relayData = new Uint8Array(relayData);
            else if (relayData && typeof relayData === "object" && relayData.buffer) {
                relayData = new Uint8Array(relayData.buffer, relayData.byteOffset ?? 0, relayData.byteLength ?? relayData.length);
            }
            else if (relayData instanceof ArrayBuffer)
                relayData = new Uint8Array(relayData);
            else
                return 0;
            if (!ip || !portNum)
                return 0;
            _relayPktCount++;
            const _now = Date.now();
            if (_relayPktCount <= 10 || _relayPktCount % 50 === 0 || _now - _lastRelayLog > 2000) {
                _lastRelayLog = _now;
                (_a.#activeInstance?.#log ?? this.#log).log("[WasmEngine->Relay] pkt #" + _relayPktCount + " size=" + relayData.byteLength + " to " + ip + ":" + portNum);
            }
            cb.sendDataToRelay?.(relayData, ip, portNum);
            return relayData.byteLength;
        });

        _a.#globalCallbacksRegistered = true;
    };
    #requireModule = (name) => {
        const preDefinedModules = {
            Promise,
            WAWebVoipWebWasmWorkerResource: {
                resourcePath: resolveWorkerScriptPath(),
                name: "WAWebVoipWebWasmWorker",
            },
            WorkerBundleResource: {
                createDedicatedWebWorker: (resource) => {
                    const scriptPath = resource?.resourcePath && fs.existsSync(resource.resourcePath)
                        ? resource.resourcePath
                        : resolveWorkerScriptPath();
                    const worker = new Worker(scriptPath, {
                        stdout: true, stderr: true,
                        workerData: {
                            wasmPath: this.#config.wasmPath,
                            wasmBinary: this.#config.wasmBinary,
                            workerModulesCode: this.#workerModulesCode,
                            loaderCode: this.#loaderCode,
                            loaderModuleName: this.#config.loaderModuleName,
                            resourcesPath: this.#config.resourcesPath,
                            enableLogs: this.#config.enableLogs,
                        },
                    });
                    worker.stdout?.on("data", () => { });
                    worker.unref?.();
                    worker.stderr?.on("data", this.#config.enableLogs ? filterWorkerStderr : () => { });
                    this.#dedicatedWorkers.add(worker);
                    worker.once?.("exit", () => this.#dedicatedWorkers.delete(worker));
                    return worker;
                },
            },
            WorkerClient: { init: () => { } },
            WorkerMessagePort: {
                WorkerMessagePort: NodeWorkerMessagePort,
                CastWorkerMessagePort: (w) => w,
                WorkerSyncedMessagePort: NodeWorkerMessagePort,
            },
            bx: Object.assign((id) => String(id), { getURL: () => "" }),
            HasteSupportData: { handle: () => { } },
            ServiceWorkerDynamicModules: { handle: () => { } },
            WhatsAppWebServiceWorker: { default: true },
            WAWebLogger: { initializeWAWebLogger: () => { } },
            WAWebSw: { initHandlers: () => { } },
            WAWebWamRuntimeProvider: { setWamRuntime: () => { } },
            WAWebWamWorkerInterface: { commit: () => { }, set: () => { } },
            ServerJSDefine: { handleDefine: () => { } },
            ix: { add: () => { } },
            MetaConfigMap: { add: () => { } },
            QPLHasteSupportDataStorage: { default: { add: () => { }, get: () => null } },
            getFalcoLogPolicy_DO_NOT_USE: { add: () => { } },
            gkx: { add: () => { } },
            justknobx: { add: () => { } },
            qex: { add: () => { } },
        };
        if (preDefinedModules[name])
            return preDefinedModules[name];
        const mod = this.#moduleRegistry.get(name);
        if (!mod)
            return {};
        if (mod.exports !== undefined)
            return mod.exports;
        const requireFn = this.#requireModule;
        const normalizeModuleResult = (value) => {
            if (value && typeof value === "object" && "exports" in value && Object.keys(value).length === 1) {
                return value.exports;
            }
            return value;
        };
        const importDefaultFn = (dep) => {
            const v = requireFn(dep);
            return v && v.__esModule ? v.default : v;
        };
        const importAllFn = (dep) => {
            const v = requireFn(dep);
            if (v == null)
                return { default: v };
            if (v.__esModule)
                return v;
            if (typeof v !== "object" && typeof v !== "function")
                return { default: v };
            const ns = {};
            for (const key of Object.keys(v))
                ns[key] = v[key];
            ns.default = v;
            return ns;
        };
        const tryMetro = () => {
            const module = { exports: {} };
            mod.factory(this.#vmContext ?? globalThis, requireFn, importDefaultFn, importAllFn, null, module, module.exports);
            return normalizeModuleResult(module.exports);
        };
        const tryLegacy = () => {
            const exports = {};
            const module = { exports };
            const resolvedDeps = mod.deps.map((dep) => requireFn(dep));
            mod.factory(this.#vmContext ?? globalThis, requireFn, requireFn, requireFn, module, exports, ...resolvedDeps);
            return normalizeModuleResult(module.exports);
        };
        let result = {};
        let metroError = null;
        try {
            result = tryMetro();
        }
        catch (e) {
            metroError = e;
        }
        if (metroError != null || (result && typeof result === "object" && Object.keys(result).length === 0)) {
            try {
                const legacyResult = tryLegacy();
                if (typeof legacyResult === "function" || (legacyResult && Object.keys(legacyResult).length > 0)) {
                    result = legacyResult;
                }
            }
            catch { }
        }
        mod.exports = result;
        return result;
    };
    #createVMContext = (memory) => {
        const callbacks = this.#config.callbacks ?? {};
        const wasmCallbacks = {
            onVoipReady: () => {
                this.#voipReadyResolver?.();
                callbacks.onVoipReady?.();
            },
            onSignalingXmpp: (data) => callbacks.onSignalingXmpp?.(data?.peerJid, data?.callId, data?.xmlPayload),
            onCallEvent: (data) => callbacks.onCallEvent?.(data?.eventType, data?.eventDataJson),
            sendDataToRelay: (data, ip, port) => {
                const config = _a.#activeInstance?.#config ?? this.#config ?? {};
                const callbacks = config.callbacks ?? {};
                const d = data?.data ?? data;
                const i = data?.ip ?? ip;
                const p = data?.port ?? port;
                return callbacks.sendDataToRelay?.(d, i, p);
            },
            loggingCallback: (data) => {
                const config = _a.#activeInstance?.#config ?? this.#config ?? {};
                const callbacks = config.callbacks ?? {};
                const level = data?.level;
                const msg = data?.message ?? "";
                const mapped = level === 1 ? "error" : level === 2 ? "warn" : level === 3 ? "log" : "debug";
                if (callbacks.onLog) {
                    callbacks.onLog(mapped, msg);
                } else if (config.enableLogs) {
                    (_a.#activeInstance?.#log ?? this.#log)[mapped]?.(`[VoIP-WASM ${mapped}] ${msg}`);
                }
            },
            initCaptureDriverJS: (data) => {
                callbacks.onAudioCaptureInit?.({
                    sampleRate: data?.sample_rate, channels: data?.channels,
                    bitsPerSample: data?.bits_per_sample, framesPerChunk: data?.frames_per_chunk,
                });
                return 0;
            },
            startCaptureJS: () => { callbacks.onAudioCaptureStart?.(); return 0; },
            stopCaptureJS: () => { callbacks.onAudioCaptureStop?.(); return 0; },
            initPlaybackDriverJS: (data) => {
                callbacks.onAudioPlaybackInit?.({
                    sampleRate: data?.sample_rate, channels: data?.channels,
                    bitsPerSample: data?.bits_per_sample, framesPerChunk: data?.frames_per_chunk,
                });
                return 0;
            },
            startPlaybackJS: () => {
                callbacks.onAudioPlaybackStart?.();
                this.#startAudioPlaybackLoop();
                return 0;
            },
            stopPlaybackJS: () => {
                this.#stopAudioPlaybackLoop();
                callbacks.onAudioPlaybackStop?.();
                return 0;
            },
            startVideoCaptureJS: (data) => {
                const inst = _a.#activeInstance ?? this;
                inst.#videoCaptureRunning = true;
                const config = inst.#config ?? {};
                const cbs = config.callbacks ?? {};
                cbs.onVideoCaptureStart?.(data);
                return 0;
            },
            onVideoFrameWasmToJs: (data) => {
                const config = _a.#activeInstance?.#config ?? this.#config ?? {};
                const callbacks = config.callbacks ?? {};
                callbacks.onVideoFrame?.(data);
            },
            stopVideoCaptureJS: () => {
                const inst = _a.#activeInstance ?? this;
                inst.#videoCaptureRunning = false;
                const config = inst.#config ?? {};
                const cbs = config.callbacks ?? {};
                cbs.onVideoCaptureStop?.();
                return 0;
            },
            startDesktopCaptureJS: () => 0,
            stopDesktopCaptureJS: () => 0,
            dataChannelStateCallback: () => 0,
            getBrowserAudioProcessingStatus: () => 7,
            getBweModelPath: () => null,
            videoFrameConsumed: () => 0,
            cryptoHkdfExtractWithSaltAndExpand: (data) => {
                const key = toByteArray(data?.key_);
                const salt = data?.salt_ ? toByteArray(data.salt_) : new Uint8Array(0);
                const info = toByteArray(data?.info_);
                const length = data?.length ?? 32;
                return callbacks.cryptoHkdf?.(key, salt, info, length) ?? new Uint8Array(length);
            },
            hmacSha256KeyGenerator: (data) => {
                const hmacData = new Uint8Array(data?.data_ ?? []);
                const hmacKey = new Uint8Array(data?.key_ ?? []);
                return callbacks.hmacSha256?.(hmacData, hmacKey) ?? new Uint8Array(32);
            },
            isParticipantKnownContact: () => true,
            getPersistentDirectoryPath: () => {
                const dir = "/tmp/voip";
                try {
                    if (!fs.existsSync(dir))
                        fs.mkdirSync(dir, { recursive: true });
                }
                catch { }
                return dir;
            },
        };
        const __d = (name, deps, factory) => {
            this.#moduleRegistry.set(name, { deps, factory, exports: undefined });
        };
        const babelHelpers = {
            extends: Object.assign,
            inheritsLoose: (sub, sup) => {
                sub.prototype = Object.create(sup.prototype);
                sub.prototype.constructor = sub;
                sub.__proto__ = sup;
            },
            objectWithoutPropertiesLoose: (source, excluded) => {
                if (source == null)
                    return {};
                const target = {};
                for (const key of Object.keys(source)) {
                    if (excluded.indexOf(key) >= 0)
                        continue;
                    target[key] = source[key];
                }
                return target;
            },
            taggedTemplateLiteralLoose: (strings, raw) => {
                if (!raw)
                    raw = strings.slice(0);
                strings.raw = raw;
                return strings;
            },
            wrapNativeSuper: (Class) => Class,
        };
        const addRunDependency = (dep) => {
            if (dep === "loading-workers" && this.#workersLoadedCount >= this.#poolSize) {
                setImmediate(() => this.#removeRunDependencyCallback?.(dep));
            }
        };
        const removeRunDependency = (_dep) => { };
        this.#removeRunDependencyCallback = removeRunDependency;
        const webCrypto = {
            getRandomValues: (arr) => {
                if (!arr || !ArrayBuffer.isView(arr)) {
                    throw new TypeError("crypto.getRandomValues expects a TypedArray");
                }
                const bytes = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
                randomFillSync(bytes);
                return arr;
            },
        };
        const selfObj = {
            __swData: { dynamic_data: { hsdp: {}, dynamic_modules: [] } },
            WhatsAppVoipWasmCallbacks: wasmCallbacks,
            WhatsAppVoipWasmWorkerCompatibleCallbacks: wasmCallbacks,
            crypto: webCrypto,
        };
        selfObj.self = selfObj;
        selfObj.window = selfObj;
        selfObj.globalThis = selfObj;
        if (typeof global !== "undefined") {
            global.WhatsAppVoipWasmCallbacks = wasmCallbacks;
            global.WhatsAppVoipWasmWorkerCompatibleCallbacks = wasmCallbacks;
        }
        const context = vm.createContext({
            self: selfObj, globalThis: selfObj, global: selfObj, window: selfObj,
            console: this.#log, setTimeout, setInterval, clearTimeout, clearInterval,
            queueMicrotask, performance, babelHelpers, __d,
            require: this.#requireModule,
            addRunDependency, removeRunDependency,
            WebAssembly, SharedArrayBuffer,
            Atomics: this.#createAtomicsWrapper(memory),
            Int8Array, Uint8Array, Int16Array, Uint16Array, Int32Array, Uint32Array,
            Float32Array, Float64Array, BigInt64Array, BigUint64Array,
            ArrayBuffer, DataView, Error, TypeError, RangeError, Promise,
            Map, Set, WeakMap, WeakSet, Symbol, Object, Array, String, Number,
            Boolean, Math, Date, JSON, RegExp, Function, Proxy, Reflect,
            crypto: webCrypto,
            WhatsAppVoipWasmCallbacks: wasmCallbacks,
            WhatsAppVoipWasmWorkerCompatibleCallbacks: wasmCallbacks,
            navigator: {
                userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
                hardwareConcurrency: 4,
            },
            process: undefined,
            document: { currentScript: null },
            location: { href: "file:///wasm" },
            Worker: class {
                constructor() { }
                postMessage() { }
                terminate() { }
                addEventListener() { }
            },
            fetch: async () => { throw new Error("fetch not supported"); },
            XMLHttpRequest: class {
                open() { }
                send() { }
                setRequestHeader() { }
            },
            Blob: class {
                constructor() { }
            },
            URL: { createObjectURL: () => "blob:fake", revokeObjectURL: () => { } },
            Image: class {
                src = "";
                onload = null;
                onerror = null;
            },
            Audio: class {
                src = "";
                addEventListener() { }
            },
            __NODE_PTHREAD: {
                getUnusedWorker: () => {
                    if (this.#unusedWorkers.length === 0)
                        return null;
                    const worker = this.#unusedWorkers.pop();
                    this.#runningWorkers.push(worker);
                    return worker;
                },
                returnWorkerToPool: (worker) => {
                    const idx = this.#runningWorkers.indexOf(worker);
                    if (idx >= 0) {
                        this.#runningWorkers.splice(idx, 1);
                        this.#unusedWorkers.push(worker);
                    }
                },
                spawnThread: (params) => {
                    const worker = this.#unusedWorkers.pop();
                    if (!worker)
                        return 6;
                    this.#runningWorkers.push(worker);
                    this.#pthreads[params.pthread_ptr] = worker;
                    worker.pthread_ptr = params.pthread_ptr;
                    const pthreadTable = this.#instance?.PThread?.pthreads;
                    if (pthreadTable)
                        pthreadTable[params.pthread_ptr] = worker;
                    worker.postMessage({
                        cmd: "run",
                        start_routine: params.startRoutine,
                        arg: params.arg,
                        pthread_ptr: params.pthread_ptr,
                    });
                    return 0;
                },
                unusedWorkersCount: () => this.#unusedWorkers.length,
                runningWorkersCount: () => this.#runningWorkers.length,
            },
            __IS_NODE_PTHREAD_ENV: true,
        });
        context.self = context;
        context.globalThis = context;
        context.global = context;
        context.window = context;
        return context;
    };
    #createAtomicsWrapper = (_memory) => {
        const atomicsWrapper = {
            add: Atomics.add.bind(Atomics),
            and: Atomics.and.bind(Atomics),
            compareExchange: Atomics.compareExchange.bind(Atomics),
            exchange: Atomics.exchange.bind(Atomics),
            isLockFree: Atomics.isLockFree.bind(Atomics),
            load: Atomics.load.bind(Atomics),
            or: Atomics.or.bind(Atomics),
            store: Atomics.store.bind(Atomics),
            sub: Atomics.sub.bind(Atomics),
            xor: Atomics.xor.bind(Atomics),
            notify: (typedArray, index, count) => {
                try {
                    return Atomics.notify(typedArray, index, count);
                }
                catch (e) {
                    if (e?.message?.includes("futex_wake") || e?.message?.includes("main_browser_thread"))
                        return 0;
                    throw e;
                }
            },
            waitAsync: Atomics.waitAsync
                ? Atomics.waitAsync.bind(Atomics)
                : () => ({ async: true, value: Promise.resolve("ok") }),
            wait: (typedArray, index, value, timeout) => {
                const currentValue = Atomics.load(typedArray, index);
                if (currentValue !== value)
                    return "not-equal";
                if (timeout !== undefined && timeout <= 0)
                    return "timed-out";
                return "timed-out";
            },
            [Symbol.toStringTag]: "Atomics",
        };
        return atomicsWrapper;
    };
}
_a = WasmEngine;
export default WasmEngine;
