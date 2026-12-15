/**
 * baileys-caller — WhatsApp voice calling for Node.js.
 *
 * Wraps WhatsApp Web's official VoIP WASM stack and routes signaling through
 * Baileys. Public surface:
 *
 *   const client = new VoipClient({ authDir })
 *   await client.connect()
 *   const call = await client.call("12345678901", { audioSource: "./hi.mp3" })
 *
 * @author ShellTear
 */
import { EventEmitter } from "node:events";
import { randomBytes, createHmac } from "node:crypto";
import { resolve } from "node:path";
import fs from "node:fs";
import { Readable } from "node:stream";
import { spawn, execFile, execFileSync } from "node:child_process";
import { WasmEngine } from "./wasm-engine.mjs";
import { RelayRtcTransport } from "./relay-transport.mjs";
import { SignalingBridge } from "./signaling.mjs";
import { AudioFeeder } from "./audio-feeder.mjs";
import { CallState } from "./types.mjs";
import { createVoipLogger } from "./logger.mjs";
import videoUtils from "../utils/video.js";
const { alignMacroblock16, rgbaToNv12, createBlackNv12Frame } = videoUtils;
export { CallState } from "./types.mjs";
const SHA256_LEN = 32;
let _baileysModule = null;
const loadBaileys = async () => {
    if (_baileysModule) return _baileysModule;
    const candidates = [
        "../../index.js",
        "../../../lib/index.js",
        "../../../../lib/index.js",
        "@areumtecnologia/wasockets",
        "@whiskeysockets/baileys"
    ];
    for (const c of candidates) {
        try {
            const mod = await import(c);
            if (mod.useMultiFileAuthState || mod.default?.useMultiFileAuthState) {
                _baileysModule = {
                    ...mod,
                    ...(mod.default || {})
                };
                return _baileysModule;
            }
        } catch {}
    }
    return _baileysModule;
};
const toBareJid = (jid) => {
    if (!jid)
        return jid;
    const at = jid.indexOf("@");
    if (at < 0)
        return jid;
    const user = jid.slice(0, at).split(":")[0];
    return `${user}@${jid.slice(at + 1)}`;
};
const computeHkdf = (key, salt, info, length) => {
    const effectiveSalt = salt && salt.length > 0 ? Buffer.from(salt) : Buffer.alloc(SHA256_LEN, 0);
    const prk = createHmac("sha256", effectiveSalt).update(key).digest();
    const blocks = Math.ceil(length / SHA256_LEN);
    const okm = Buffer.alloc(blocks * SHA256_LEN);
    let prev = Buffer.alloc(0);
    for (let i = 1; i <= blocks; i += 1) {
        prev = createHmac("sha256", prk)
            .update(prev)
            .update(info)
            .update(Buffer.from([i]))
            .digest();
        prev.copy(okm, (i - 1) * SHA256_LEN);
    }
    return new Uint8Array(okm.buffer, okm.byteOffset, length);
};
const computeHmacSha256 = (data, key) => {
    const result = createHmac("sha256", Buffer.from(key)).update(data).digest();
    return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
};
const isCallReceiptNode = (node) => {
    if (node?.tag !== "receipt")
        return false;
    const child = Array.isArray(node.content) ? node.content[0] : null;
    return !!(child?.attrs?.["call-id"] || child?.attrs?.call_id);
};
function convertAndResampleAudio(input, options = {}) {
    const fromRate = Number(options.sampleRate) || 16000;
    const toRate = 16000;
    
    let float32;
    if (input instanceof Float32Array) {
        float32 = input;
    } else if (Buffer.isBuffer(input)) {
        const numSamples = Math.floor(input.length / 2);
        float32 = new Float32Array(numSamples);
        for (let i = 0; i < numSamples; i++) {
            const val = input.readInt16LE(i * 2);
            float32[i] = val < 0 ? val / 32768 : val / 32767;
        }
    } else if (input instanceof Int16Array) {
        float32 = new Float32Array(input.length);
        for (let i = 0; i < input.length; i++) {
            float32[i] = input[i] < 0 ? input[i] / 32768 : input[i] / 32767;
        }
    } else if (Array.isArray(input)) {
        float32 = new Float32Array(input);
    } else {
        throw new Error("Formato de áudio não suportado em pushAudio. Esperado Float32Array, Int16Array ou Buffer PCM.");
    }

    if (fromRate === toRate) {
        return float32;
    }

    const ratio = fromRate / toRate;
    const outLength = Math.round(float32.length / ratio);
    const out = new Float32Array(outLength);
    for (let i = 0; i < outLength; i++) {
        const srcPos = i * ratio;
        const index = Math.floor(srcPos);
        const frac = srcPos - index;
        const s1 = float32[index] || 0;
        const s2 = float32[index + 1] !== undefined ? float32[index + 1] : s1;
        out[i] = s1 + frac * (s2 - s1);
    }
    return out;
}

const detectVideoInNode = (n) => {
    if (!n || typeof n !== "object") return false;
    if (n.tag === "video") return true;
    const a = n.attrs || {};
    if (a.video === "1" || a.video === "true" || a.type === "video" || a["call-type"] === "video" || a.media === "video") {
        return true;
    }
    if (Array.isArray(n.content)) {
        return n.content.some(detectVideoInNode);
    }
    return false;
};

const extractCallInfoVideo = (info) => {
    if (!info || typeof info !== "object") {
        return { isVideo: false, localVideo: false, remoteVideo: false, upgradeRequested: false, upgradeCancelled: false };
    }
    const callInfo = info.call_info ?? info.callInfo ?? info;
    const selfInfo = callInfo.self ?? callInfo.self_info ?? {};
    const participants = Array.isArray(callInfo.participants) ? callInfo.participants : [];
    const selfVideoState = Number(selfInfo.video_state ?? callInfo.self_video_state ?? 0);
    const directPeerState = callInfo.peer_video_state ?? callInfo.video_state ?? callInfo.videoState ?? callInfo.new_video_state;
    const peerVideoStates = participants.map((p) => Number(p?.video_state ?? p?.videoState ?? 0));
    if (directPeerState !== undefined && directPeerState !== null && !Number.isNaN(Number(directPeerState))) {
        peerVideoStates.push(Number(directPeerState));
    }
    const strState = String(directPeerState ?? callInfo.state_str ?? "").toLowerCase();
    // kVideoState enum: 0=Disabled, 1=Enabled, 2=Paused, 3=UpgradeRequest, 4=UpgradeAccept, 5=UpgradeReject, 6=Stopped, 7=UpgradeCancel...
    const upgradeRequested =
        peerVideoStates.some((s) => s === 3) ||
        strState.includes("upgrade_request") ||
        strState.includes("upgraderequest") ||
        Boolean(callInfo.upgrade_in_progress && !selfVideoState);
    const upgradeCancelled =
        peerVideoStates.some((s) => s === 5 || s === 7) ||
        strState.includes("upgrade_cancel") ||
        strState.includes("upgrade_reject") ||
        strState.includes("upgradecancel") ||
        strState.includes("upgradereject");
    const remoteVideo = peerVideoStates.some((s) => s === 1 || s === 2 || s === 4) || Boolean(callInfo.peer_video_enabled);
    const localVideo = selfVideoState === 1 || selfVideoState === 2 || selfVideoState === 4;
    const isVideo = Boolean(
        callInfo.video_enabled ||
        callInfo.is_video_call ||
        callInfo.is_video ||
        callInfo.video_enabled_at_call_start ||
        localVideo ||
        remoteVideo
    );
    return { isVideo, localVideo, remoteVideo, upgradeRequested, upgradeCancelled, selfVideoState, peerVideoStates };
};

let _cachedScreens = null;
let _cachedScreensAt = 0;

const parseWindowsMonitors = () => {
    const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WaDpiHelper {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
}
"@
try { [WaDpiHelper]::SetProcessDpiAwareness(2) | Out-Null } catch { try { [WaDpiHelper]::SetProcessDPIAware() | Out-Null } catch {} }
Add-Type -AssemblyName System.Windows.Forms
$screens = @([System.Windows.Forms.Screen]::AllScreens)
$out = for ($i = 0; $i -lt $screens.Length; $i++) {
    $s = $screens[$i]
    [PSCustomObject]@{
        index = $i
        id = "monitor-$i"
        name = if ($s.Primary) { "Monitor $($i + 1) (Principal)" } else { "Monitor $($i + 1)" }
        deviceName = $s.DeviceName
        primary = [bool]$s.Primary
        x = $s.Bounds.X
        y = $s.Bounds.Y
        width = $s.Bounds.Width
        height = $s.Bounds.Height
    }
}
ConvertTo-Json -InputObject @($out) -Compress
`;
    const raw = execFileSync("powershell", ["-NoProfile", "-Command", psScript], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 6000,
    }).trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
};

const parseLinuxMonitors = () => {
    const raw = execFileSync("xrandr", ["--query"], { encoding: "utf8", timeout: 4000 });
    const monitors = [];
    const re = /^(\S+)\s+connected\s+(primary\s+)?(\d+)x(\d+)\+(-?\d+)\+(-?\d+)/gm;
    let m;
    let i = 0;
    while ((m = re.exec(raw)) !== null) {
        const primary = Boolean(m[2]);
        monitors.push({
            index: i,
            id: `monitor-${i}`,
            name: primary ? `Monitor ${i + 1} (${m[1]} - Principal)` : `Monitor ${i + 1} (${m[1]})`,
            deviceName: m[1],
            primary,
            width: Number(m[3]),
            height: Number(m[4]),
            x: Number(m[5]),
            y: Number(m[6]),
        });
        i++;
    }
    return monitors;
};

const parseMacMonitors = () => {
    let output = "";
    try {
        execFileSync("ffmpeg", ["-f", "avfoundation", "-list_devices", "true", "-i", ""], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 4000 });
    } catch (err) {
        output = String(err?.stderr || "");
    }
    const monitors = [];
    const re = /\[(\d+)\]\s+Capture screen\s+(\d+)/gi;
    let m;
    let i = 0;
    while ((m = re.exec(output)) !== null) {
        monitors.push({
            index: i,
            id: `monitor-${i}`,
            avIndex: Number(m[1]),
            name: i === 0 ? `Monitor ${i + 1} (Principal)` : `Monitor ${i + 1}`,
            deviceName: `Capture screen ${m[2]}`,
            primary: i === 0,
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        });
        i++;
    }
    return monitors;
};

export function listScreensSync(forceRefresh = false) {
    if (!forceRefresh && _cachedScreens && Date.now() - _cachedScreensAt < 5000) {
        return _cachedScreens;
    }
    let monitors = [];
    try {
        if (process.platform === "win32") {
            monitors = parseWindowsMonitors();
        } else if (process.platform === "darwin") {
            monitors = parseMacMonitors();
        } else {
            monitors = parseLinuxMonitors();
        }
    } catch {}
    if (!monitors.length) {
        monitors = [{
            index: 0,
            id: "monitor-0",
            name: "Monitor 1 (Principal)",
            deviceName: "desktop",
            primary: true,
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        }];
    }
    _cachedScreens = monitors;
    _cachedScreensAt = Date.now();
    return monitors;
}

export async function listScreens(forceRefresh = false) {
    if (!forceRefresh && _cachedScreens && Date.now() - _cachedScreensAt < 5000) {
        return _cachedScreens;
    }
    if (process.platform !== "win32") {
        return listScreensSync(forceRefresh);
    }
    const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WaDpiHelper {
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int value);
}
"@
try { [WaDpiHelper]::SetProcessDpiAwareness(2) | Out-Null } catch { try { [WaDpiHelper]::SetProcessDPIAware() | Out-Null } catch {} }
Add-Type -AssemblyName System.Windows.Forms
$screens = @([System.Windows.Forms.Screen]::AllScreens)
$out = for ($i = 0; $i -lt $screens.Length; $i++) {
    $s = $screens[$i]
    [PSCustomObject]@{
        index = $i
        id = "monitor-$i"
        name = if ($s.Primary) { "Monitor $($i + 1) (Principal)" } else { "Monitor $($i + 1)" }
        deviceName = $s.DeviceName
        primary = [bool]$s.Primary
        x = $s.Bounds.X
        y = $s.Bounds.Y
        width = $s.Bounds.Width
        height = $s.Bounds.Height
    }
}
ConvertTo-Json -InputObject @($out) -Compress
`;
    return new Promise((resolveScreens) => {
        execFile("powershell", ["-NoProfile", "-Command", psScript], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 6000,
        }, (err, stdout) => {
            if (!err && stdout?.trim()) {
                try {
                    const parsed = JSON.parse(stdout.trim());
                    const monitors = Array.isArray(parsed) ? parsed : [parsed];
                    if (monitors.length) {
                        _cachedScreens = monitors;
                        _cachedScreensAt = Date.now();
                        return resolveScreens(monitors);
                    }
                } catch {}
            }
            resolveScreens(listScreensSync(true));
        });
    });
}

class WavFileWriter {
    filePath;
    channels;
    sampleRate;
    bytesWritten = 0;
    fd = null;
    source = "mixed";

    constructor(filePath, channels = 1, sampleRate = 16000) {
        this.filePath = filePath;
        this.channels = channels;
        this.sampleRate = sampleRate;
        try {
            this.fd = fs.openSync(filePath, "w");
            fs.writeSync(this.fd, Buffer.alloc(44, 0), 0, 44, 0);
        } catch (err) {
            this.fd = null;
        }
    }

    writeMono(pcmFloat32) {
        if (!this.fd || !pcmFloat32) return;
        try {
            const buf = Buffer.alloc(pcmFloat32.length * 2);
            for (let i = 0; i < pcmFloat32.length; i++) {
                const s = Math.max(-1, Math.min(1, pcmFloat32[i]));
                buf.writeInt16LE(s < 0 ? s * 0x8000 : s * 0x7fff, i * 2);
            }
            fs.writeSync(this.fd, buf);
            this.bytesWritten += buf.byteLength;
        } catch {}
    }

    writeStereo(rxFloat32, txFloat32) {
        if (!this.fd) return;
        try {
            const len = Math.max(rxFloat32?.length || 0, txFloat32?.length || 0);
            const buf = Buffer.alloc(len * 4);
            for (let i = 0; i < len; i++) {
                const rxSample = rxFloat32 && i < rxFloat32.length ? rxFloat32[i] : 0;
                const txSample = txFloat32 && i < txFloat32.length ? txFloat32[i] : 0;
                const sRx = Math.max(-1, Math.min(1, rxSample));
                const sTx = Math.max(-1, Math.min(1, txSample));
                buf.writeInt16LE(sRx < 0 ? sRx * 0x8000 : sRx * 0x7fff, i * 4);
                buf.writeInt16LE(sTx < 0 ? sTx * 0x8000 : sTx * 0x7fff, i * 4 + 2);
            }
            fs.writeSync(this.fd, buf);
            this.bytesWritten += buf.byteLength;
        } catch {}
    }

    close() {
        if (!this.fd) return;
        try {
            const header = Buffer.alloc(44);
            const blockAlign = this.channels * 2;
            const byteRate = this.sampleRate * blockAlign;
            const dataLength = this.bytesWritten;
            const riffLength = dataLength + 36;

            header.write("RIFF", 0);
            header.writeUInt32LE(riffLength, 4);
            header.write("WAVE", 8);
            header.write("fmt ", 12);
            header.writeUInt32LE(16, 16);
            header.writeUInt16LE(1, 20); // PCM format
            header.writeUInt16LE(this.channels, 22);
            header.writeUInt32LE(this.sampleRate, 24);
            header.writeUInt32LE(byteRate, 28);
            header.writeUInt16LE(blockAlign, 32);
            header.writeUInt16LE(16, 34); // 16-bit
            header.write("data", 36);
            header.writeUInt32LE(dataLength, 40);

            fs.writeSync(this.fd, header, 0, 44, 0);
            fs.closeSync(this.fd);
        } catch {}
        this.fd = null;
    }
}

/** A live or recently-ended call. */
export class ActiveCall extends EventEmitter {
    callId;
    engine;
    isVideo;
    peer = null;
    caller = null;
    direction = "outbound";
    telemetry = null;

    #state = CallState.Idle;
    #endResolver;
    #endPromise;
    #endTimer = null;
    #ended = false;
    #feeder = null;
    #relay = null;

    // Timing
    #offerTimestamp = Date.now();
    #ringingTimestamp = null;
    #connectedTimestamp = null;
    #endedTimestamp = null;

    // Audio & VAD metrics
    #inputVolumeGain = 1.0;
    #outputVolumeGain = 1.0;
    #vadEnabled = true;
    #vadThresholdDbfs = -38;
    #vadSilenceTimeoutMs = 600;
    #vadSpeechDebounceFrames = 2;
    #consecutiveSpeechFrames = 0;
    #isSpeaking = false;
    #lastSpeechTime = 0;

    #packetsReceived = 0;
    #packetsSent = 0;
    #bytesReceived = 0;
    #bytesSent = 0;
    #speechFrames = 0;
    #silenceFrames = 0;
    #sumVolumeDbfs = 0;
    #peakVolumeDbfs = -96;
    #lastTxChunk = null;

    // Video controls
    #videoPaused = false;
    #videoFps = 15;
    #videoFramesReceived = 0;
    #videoFramesSent = 0;
    #localVideoEnabled = false;
    #remoteVideoEnabled = false;
    #pendingRemoteVideoUpgrade = false;
    #activeScreenMonitor = null;
    #screenShareOptions = null;
    #isSwitchingScreen = false;

    // Streams & Recording
    #rxStreams = [];
    #txStreams = [];
    #recorder = null;
    #recordingPath = null;
    #lastRecordingPath = null;
    #statsInterval = null;
    #lastStatsRxBytes = 0;
    #lastStatsTxBytes = 0;
    #lastStatsTime = Date.now();

    /** @internal mirrors the source path for the audio feeder */
    _audioSource = "silence";

    constructor(callId, engine, durationMs, isVideo = false) {
        super();
        this.callId = callId;
        this.engine = engine;
        this.isVideo = Boolean(isVideo);
        this.#localVideoEnabled = Boolean(isVideo);
        this.#remoteVideoEnabled = Boolean(isVideo);
        this.#endPromise = new Promise((res) => { this.#endResolver = res; });
        if (durationMs > 0) {
            this.#endTimer = setTimeout(() => this.end(), durationMs);
        }
    }

    get state() { return this.#state; }

    end = (reason = "local_hangup") => {
        this._forceEnd(reason);
    };

    mute = (muted) => {
        try {
            this.engine.setMute(muted);
        }
        catch { }
    };

    waitForEnd = () => this.#endPromise;

    /** @internal — called by VoipClient on WASM call-state change */
    _updateState = (state) => {
        this.#state = state;
        if (state === CallState.PreacceptReceived) {
            this.#ringingTimestamp = Date.now();
            this.emit("ringing");
        } else if (state === CallState.AcceptReceived || state === CallState.Active) {
            if (!this.#connectedTimestamp) {
                this.#connectedTimestamp = Date.now();
                this.emit("connected");
            }
            if (!this.#statsInterval) {
                this.#statsInterval = setInterval(() => {
                    if (this.#state !== CallState.Active && this.#state !== CallState.AcceptReceived) return;
                    const stats = this.getStats();
                    this.emit("stats", stats);
                }, 1000);
                this.#statsInterval.unref?.();
            }
        } else if (state === CallState.Idle || state === CallState.Ending) {
            this._forceEnd("ended");
        }
    };

    pushAudio = (audioData, options = {}) => {
        const float32 = convertAndResampleAudio(audioData, options);
        this.emit("audio_tx", float32);
    };

    clearAudioQueue = () => {
        this.#feeder?.clearQueue?.();
    };

    pushVideoRgba = (rgbaBuffer, width, height) => {
        const nv12 = Buffer.from(rgbaToNv12(rgbaBuffer, width, height));
        this.pushVideo(nv12, width, height);
    };

    pushVideo = (frameBuffer, width, height, orientation = 0) => {
        this.emit("video_tx", { frameBuffer, width, height, orientation });
    };

    #screenShareProcess = null;

    get isSharingScreen() {
        return Boolean(this.#screenShareProcess && !this.#screenShareProcess.killed);
    }

    get activeScreenMonitor() {
        return this.#activeScreenMonitor;
    }

    get isLocalVideoEnabled() {
        return this.#localVideoEnabled;
    }

    get isRemoteVideoEnabled() {
        return this.#remoteVideoEnabled;
    }

    #resolveTargetMonitor = (options = {}) => {
        if (options.allMonitors === true) return null;
        if (options.monitor && typeof options.monitor === "object" && Number.isFinite(options.monitor.width) && Number.isFinite(options.monitor.height)) {
            return options.monitor;
        }
        const screens = listScreensSync();
        if (!screens.length) return null;
        const requestedIdx = options.monitorIndex ?? options.screenIndex;
        if (requestedIdx !== undefined && requestedIdx !== null && requestedIdx !== "") {
            const idxNum = Number(requestedIdx);
            if (Number.isFinite(idxNum) && screens[idxNum]) {
                return screens[idxNum];
            }
            const byId = screens.find((s) => s.id === requestedIdx || s.deviceName === requestedIdx);
            if (byId) return byId;
        }
        return screens.find((s) => s.primary) || screens[0];
    };

    /**
     * Start transmitting a specific local monitor over video uplink in real-time (clean NV12, aspect-preserved)
     * @param {Object} [options]
     * @param {number} [options.fps=15] Frame rate (10-30 FPS)
     * @param {number} [options.width=768] Frame width (rounded to multiple of 16)
     * @param {number} [options.height=432] Frame height (rounded to multiple of 16)
     * @param {number|string} [options.monitorIndex] Monitor index or id from listScreens()
     * @param {Object} [options.monitor] Explicit monitor bounds { x, y, width, height, name }
     * @param {boolean} [options.allMonitors=false] Capture entire virtual desktop if true
     */
    startScreenShare = (options = {}) => {
        if (this.#ended) {
            throw new Error("Cannot start screen share on an ended call.");
        }

        // Automatically upgrade audio-only call to video so peer receives the shared screen
        if (!this.isVideo) {
            try {
                this.enableVideo();
            } catch {}
        } else if (this.#videoPaused || !this.#localVideoEnabled) {
            try {
                this.resumeVideo();
            } catch {}
        }

        const wasSwitching = this.#isSwitchingScreen;
        if (this.isSharingScreen) {
            const prev = this.#screenShareProcess;
            this.#screenShareProcess = null;
            this.#isSwitchingScreen = true;
            try { prev.kill("SIGTERM"); } catch { try { prev.kill(); } catch {} }
        }

        const fps = Math.max(5, Math.min(30, Number(options.fps) || 15));
        // Align to 16px macroblocks for crisp VP8/NV12 encoding without edge artifacts
        const { width, height } = alignMacroblock16(options.width ?? 768, options.height ?? 432);
        const frameSize = Math.floor(width * height * 1.5); // NV12 = 1.5 bytes per pixel

        const monitor = this.#resolveTargetMonitor(options);
        this.#activeScreenMonitor = monitor;
        this.#screenShareOptions = { ...options, fps, width, height, monitor };

        let inputArgs = [];
        const platform = process.platform;
        if (platform === "win32") {
            inputArgs = ["-loglevel", "error", "-f", "gdigrab", "-draw_mouse", "1", "-framerate", String(fps)];
            if (monitor && Number.isFinite(monitor.width) && Number.isFinite(monitor.height)) {
                inputArgs.push(
                    "-offset_x", String(Math.trunc(monitor.x || 0)),
                    "-offset_y", String(Math.trunc(monitor.y || 0)),
                    "-video_size", `${Math.trunc(monitor.width)}x${Math.trunc(monitor.height)}`
                );
            }
            inputArgs.push("-i", options.screen || "desktop");
        } else if (platform === "darwin") {
            const avTarget = monitor?.avIndex !== undefined ? `${monitor.avIndex}:none` : (options.screen || "1:none");
            inputArgs = ["-loglevel", "error", "-f", "avfoundation", "-framerate", String(fps), "-i", avTarget];
        } else {
            const display = options.screen || process.env.DISPLAY || ":0.0";
            inputArgs = ["-loglevel", "error", "-f", "x11grab", "-framerate", String(fps)];
            if (monitor && Number.isFinite(monitor.width) && Number.isFinite(monitor.height)) {
                inputArgs.push("-video_size", `${Math.trunc(monitor.width)}x${Math.trunc(monitor.height)}`);
                inputArgs.push("-i", `${display}+${Math.trunc(monitor.x || 0)},${Math.trunc(monitor.y || 0)}`);
            } else {
                inputArgs.push("-i", display);
            }
        }

        // Aspect-preserving Lanczos scale + black letterbox/pillarbox padding + native NV12 output
        const vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=nv12`;
        const args = [
            ...inputArgs,
            "-vf", vf,
            "-f", "rawvideo",
            "-pix_fmt", "nv12",
            "pipe:1"
        ];

        try {
            const child = spawn("ffmpeg", args, {
                stdio: ["ignore", "pipe", "pipe"],
                windowsHide: true
            });

            this.#screenShareProcess = child;
            this.#isSwitchingScreen = false;
            let accumulator = Buffer.alloc(0);
            let stderrBuf = "";

            child.stderr?.on?.("data", (d) => {
                stderrBuf = (stderrBuf + d.toString("utf8")).slice(-500);
            });

            child.stdout?.on?.("data", (chunk) => {
                if (this.#screenShareProcess !== child || this.#ended) return;
                accumulator = accumulator.length ? Buffer.concat([accumulator, chunk]) : chunk;

                while (accumulator.length >= frameSize) {
                    // Always take the freshest complete frame if multiple queued to prevent latency buildup
                    if (accumulator.length >= frameSize * 2) {
                        const skipFrames = Math.floor(accumulator.length / frameSize) - 1;
                        accumulator = accumulator.subarray(skipFrames * frameSize);
                    }
                    const frameNv12 = Buffer.from(accumulator.subarray(0, frameSize));
                    accumulator = accumulator.subarray(frameSize);
                    this.pushVideo(frameNv12, width, height);
                }
            });

            child.on?.("error", (err) => {
                if (this.#screenShareProcess === child) {
                    this.#screenShareProcess = null;
                    this.#activeScreenMonitor = null;
                }
                this.emit("screenshare:error", err);
            });

            child.on?.("exit", (code) => {
                if (this.#screenShareProcess === child) {
                    this.#screenShareProcess = null;
                    if (!this.#isSwitchingScreen) {
                        if (code && code !== 0 && stderrBuf.trim()) {
                            this.emit("screenshare:error", new Error(stderrBuf.trim()));
                        }
                        this.#activeScreenMonitor = null;
                        this.emit("screenshare:stopped", code);
                    }
                }
            });

            const eventPayload = { width, height, fps, monitor };
            if (wasSwitching) {
                this.emit("screenshare:switched", eventPayload);
            }
            this.emit("screenshare:started", eventPayload);
            return child;
        } catch (err) {
            this.#screenShareProcess = null;
            this.#isSwitchingScreen = false;
            throw err;
        }
    };

    /**
     * Switch the shared monitor seamlessly while keeping the active call alive
     * @param {number|string|Object} monitorOrIndex Monitor index, id, or monitor object
     * @param {Object} [extraOpts] Optional fps/width/height overrides
     */
    switchScreenMonitor = (monitorOrIndex, extraOpts = {}) => {
        if (this.#ended) {
            throw new Error("Cannot switch screen monitor on an ended call.");
        }
        const baseOpts = this.#screenShareOptions || {};
        const nextOpts = {
            fps: baseOpts.fps ?? 15,
            width: baseOpts.width ?? 768,
            height: baseOpts.height ?? 432,
            ...extraOpts,
        };
        if (monitorOrIndex && typeof monitorOrIndex === "object") {
            nextOpts.monitor = monitorOrIndex;
            delete nextOpts.monitorIndex;
        } else {
            nextOpts.monitorIndex = monitorOrIndex;
            delete nextOpts.monitor;
        }
        this.#isSwitchingScreen = true;
        return this.startScreenShare(nextOpts);
    };

    /**
     * Stop transmitting desktop screen
     */
    stopScreenShare = () => {
        this.#isSwitchingScreen = false;
        this.#activeScreenMonitor = null;
        if (this.#screenShareProcess) {
            const p = this.#screenShareProcess;
            this.#screenShareProcess = null;
            try {
                p.kill("SIGTERM");
            } catch {
                try { p.kill(); } catch {}
            }
            this.emit("screenshare:stopped", 0);
        }
    };

    /** @internal */
    _setFeeder = (feeder) => {
        this.#feeder = feeder;
        if (this.#outputVolumeGain !== 1.0) {
            feeder?.setVolume?.(this.#outputVolumeGain);
        }
    };

    /** @internal */
    _setRelay = (relay) => {
        this.#relay = relay;
    };

    /** @internal */
    _emitVideo = (data) => {
        this.#videoFramesReceived++;
        this.emit("video", data);
    };

    /** @internal */
    _emitVideoOut = (data) => {
        this.#videoFramesSent++;
        this.emit("video_out", data);
        this.emit("video:out", data);
    };

    /** @internal */
    _emitAudio = (pcm) => {
        this.#packetsReceived++;
        this.#bytesReceived += pcm.byteLength;

        let effectivePcm = pcm;
        if (this.#inputVolumeGain !== 1.0) {
            effectivePcm = new Float32Array(pcm.length);
            for (let i = 0; i < pcm.length; i++) {
                effectivePcm[i] = Math.max(-1, Math.min(1, pcm[i] * this.#inputVolumeGain));
            }
        }

        // Calculate RMS and volume in dBFS
        let sumSquares = 0;
        for (let i = 0; i < effectivePcm.length; i++) {
            sumSquares += effectivePcm[i] * effectivePcm[i];
        }
        const rms = Math.sqrt(sumSquares / effectivePcm.length);
        const dbfs = rms > 1e-5 ? 20 * Math.log10(rms) : -96;

        if (this.#vadEnabled) {
            if (dbfs >= this.#vadThresholdDbfs) {
                this.#speechFrames++;
                this.#sumVolumeDbfs += dbfs;
                if (dbfs > this.#peakVolumeDbfs) this.#peakVolumeDbfs = dbfs;

                this.#consecutiveSpeechFrames++;
                this.#lastSpeechTime = Date.now();

                if (this.#consecutiveSpeechFrames >= this.#vadSpeechDebounceFrames && !this.#isSpeaking) {
                    this.#isSpeaking = true;
                    this.emit("speaking", { volumeDbfs: Number(dbfs.toFixed(1)), rms });
                }
            } else {
                this.#silenceFrames++;
                this.#consecutiveSpeechFrames = 0;

                if (this.#isSpeaking && (Date.now() - this.#lastSpeechTime >= this.#vadSilenceTimeoutMs)) {
                    this.#isSpeaking = false;
                    this.emit("silence", { durationMs: Date.now() - this.#lastSpeechTime });
                }
            }
        }

        // Deliver to Rx streams
        if (this.#rxStreams.length > 0) {
            for (const item of this.#rxStreams) {
                if (item.format === "int16") {
                    const buf = Buffer.alloc(effectivePcm.length * 2);
                    for (let i = 0; i < effectivePcm.length; i++) {
                        const s = Math.max(-1, Math.min(1, effectivePcm[i]));
                        buf.writeInt16LE(s < 0 ? s * 0x8000 : s * 0x7fff, i * 2);
                    }
                    item.stream.push(buf);
                } else {
                    item.stream.push(Buffer.from(effectivePcm.buffer, effectivePcm.byteOffset, effectivePcm.byteLength));
                }
            }
        }

        // Deliver to file recorder
        if (this.#recorder) {
            if (this.#recorder.channels === 2) {
                this.#recorder.writeStereo(effectivePcm, this.#lastTxChunk);
            } else {
                if (this.#recorder.source === "rx" || this.#recorder.source === "mixed") {
                    this.#recorder.writeMono(effectivePcm);
                }
            }
        }

        this.emit("audio", effectivePcm);
    };

    /** @internal */
    _emitAudioOut = (pcm) => {
        this.#packetsSent++;
        this.#bytesSent += pcm.byteLength;
        this.#lastTxChunk = pcm;

        // Deliver to Tx streams
        if (this.#txStreams.length > 0) {
            for (const item of this.#txStreams) {
                if (item.format === "int16") {
                    const buf = Buffer.alloc(pcm.length * 2);
                    for (let i = 0; i < pcm.length; i++) {
                        const s = Math.max(-1, Math.min(1, pcm[i]));
                        buf.writeInt16LE(s < 0 ? s * 0x8000 : s * 0x7fff, i * 2);
                    }
                    item.stream.push(buf);
                } else {
                    item.stream.push(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
                }
            }
        }

        // Deliver to file recorder if mono and source is tx
        if (this.#recorder && this.#recorder.channels === 1 && this.#recorder.source === "tx") {
            this.#recorder.writeMono(pcm);
        }

        this.emit("audio_out", pcm);
        this.emit("audio:out", pcm);
    };

    /** @internal */
    _forceEnd = (reason) => {
        if (this.#ended)
            return;
        this.#ended = true;
        this.#endedTimestamp = Date.now();

        if (this.#endTimer) {
            clearTimeout(this.#endTimer);
            this.#endTimer = null;
        }
        if (this.#statsInterval) {
            clearInterval(this.#statsInterval);
            this.#statsInterval = null;
        }

        this.stopRecording();
        this.stopScreenShare();

        for (const item of this.#rxStreams) item.stream.push(null);
        for (const item of this.#txStreams) item.stream.push(null);
        this.#rxStreams = [];
        this.#txStreams = [];

        try {
            this.engine.endCall(0, reason === "local_hangup");
        } catch {}

        const telemetry = this.#buildTelemetry(reason);
        const summary = this.getSummary(reason);
        this.telemetry = telemetry;
        this.summary = summary;
        this.emit("telemetry", telemetry);

        this.emit("ended", reason, summary);
        this.#endResolver(reason);
    };

    get isRecording() {
        return Boolean(this.#recorder);
    }

    get recordingPath() {
        return this.#recordingPath || this.#lastRecordingPath;
    }

    get connectedTime() {
        return this.#connectedTimestamp;
    }

    get startTime() {
        return this.#offerTimestamp;
    }

    getSummary = (reason = "in_progress") => {
        const now = this.#endedTimestamp || Date.now();
        const totalDuration = Math.max(0, Math.round((now - this.#offerTimestamp) / 1000));
        const talkDuration = this.#connectedTimestamp ? Math.max(0, Math.round((now - this.#connectedTimestamp) / 1000)) : 0;
        return {
            callId: this.callId,
            direction: this.direction,
            peer: this.peer || null,
            target: this.peer?.phoneNumber || this.peer?.pnJid || "",
            isVideo: Boolean(this.isVideo),
            reason: reason || "normal",
            startTime: this.#offerTimestamp,
            connectedTime: this.#connectedTimestamp,
            endedTime: this.#endedTimestamp || now,
            totalDuration,
            talkDuration,
            packetsSent: this.#packetsSent,
            packetsReceived: this.#packetsReceived,
            videoFramesSent: this.#videoFramesSent,
            videoFramesReceived: this.#videoFramesReceived,
            recordingPath: this.#recordingPath || this.#lastRecordingPath || null,
        };
    };

    // ── Streams & Recording ───────────────────────────────────────────────────
    getRxStream = (options = {}) => {
        const format = options.format || "int16";
        const stream = new Readable({ read() {} });
        this.#rxStreams.push({ stream, format });
        return stream;
    };

    getTxStream = (options = {}) => {
        const format = options.format || "int16";
        const stream = new Readable({ read() {} });
        this.#txStreams.push({ stream, format });
        return stream;
    };

    recordToFile = (filePath, options = {}) => {
        if (this.#recorder) {
            this.#recorder.close();
        }
        const source = options.source || "mixed";
        const channels = options.channels || (source === "both" ? 2 : 1);
        const sampleRate = options.sampleRate || 16000;
        this.#recorder = new WavFileWriter(filePath, channels, sampleRate);
        this.#recorder.source = source;
        this.#recordingPath = filePath;
        this.#lastRecordingPath = filePath;
        return this.#recorder;
    };

    stopRecording = () => {
        if (this.#recorder) {
            this.#recorder.close();
            this.#recorder = null;
            this.#recordingPath = null;
        }
    };

    // ── Controls ─────────────────────────────────────────────────────────────
    setInputVolume = (gain) => {
        this.#inputVolumeGain = Math.max(0, Number(gain) || 1.0);
    };

    setOutputVolume = (gain) => {
        this.#outputVolumeGain = Math.max(0, Number(gain) || 1.0);
        this.#feeder?.setVolume?.(this.#outputVolumeGain);
    };

    pauseAudio = () => {
        this.#feeder?.pause?.();
    };

    resumeAudio = () => {
        this.#feeder?.resume?.();
    };

    playFile = (filePath) => {
        this._audioSource = filePath;
        this.#feeder?.playFile?.(filePath);
    };

    pauseVideo = () => {
        this.#videoPaused = true;
        this.#localVideoEnabled = false;
        try { this.engine?.setVideoMute?.(true); } catch {}
        try { this.engine?.videoStreamPause?.(); } catch {}
        try { this.engine?.broadcastVideoState?.(); } catch {}
        this.emit("video:state", {
            isVideo: this.isVideo,
            localVideoEnabled: false,
            remoteVideoEnabled: this.#remoteVideoEnabled,
            paused: true,
            mode: this.isVideo ? "video" : "audio",
            source: "local_mute",
        });
    };

    resumeVideo = () => {
        if (!this.isVideo) {
            return this.enableVideo();
        }
        this.#videoPaused = false;
        this.#localVideoEnabled = true;
        try { this.engine?.setVideoMute?.(false); } catch {}
        try { this.engine?.videoStreamResume?.(); } catch {}
        try { this.engine?.broadcastVideoState?.(); } catch {}
        this.emit("video:state", {
            isVideo: true,
            localVideoEnabled: true,
            remoteVideoEnabled: this.#remoteVideoEnabled,
            paused: false,
            mode: "video",
            source: "local_unmute",
        });
    };

    /**
     * Upgrade an active audio call to video (or re-enable video if downgraded)
     */
    enableVideo = () => {
        if (this.#ended) {
            throw new Error("Cannot enable video on an ended call.");
        }
        const wasVideo = this.isVideo;
        this.isVideo = true;
        this.#videoPaused = false;
        this.#localVideoEnabled = true;

        if (!wasVideo) {
            try { this.engine?.requestVideoUpgrade?.(); } catch {}
        }
        try { this.engine?.setVideoMute?.(false); } catch {}
        try { this.engine?.videoStreamResume?.(); } catch {}
        try { this.engine?.broadcastVideoState?.(); } catch {}

        const state = {
            isVideo: true,
            localVideoEnabled: true,
            remoteVideoEnabled: this.#remoteVideoEnabled,
            paused: false,
            mode: "video",
            source: wasVideo ? "local_resume" : "local_upgrade",
        };
        if (!wasVideo) {
            this.emit("video:upgraded", state);
        }
        this.emit("video:state", state);
        return state;
    };

    upgradeToVideo = () => this.enableVideo();

    /**
     * Downgrade an active video call back to audio-only
     */
    disableVideo = () => {
        if (this.#ended) {
            throw new Error("Cannot disable video on an ended call.");
        }
        if (this.isSharingScreen) {
            this.stopScreenShare();
        }
        this.isVideo = false;
        this.#videoPaused = true;
        this.#localVideoEnabled = false;

        try { this.engine?.setVideoMute?.(true); } catch {}
        try { this.engine?.videoStreamPause?.(); } catch {}
        try { this.engine?.broadcastVideoState?.(); } catch {}
        try { this.engine?.resetVideoUplink?.(); } catch {}

        const state = {
            isVideo: false,
            localVideoEnabled: false,
            remoteVideoEnabled: this.#remoteVideoEnabled,
            paused: true,
            mode: "audio",
            source: "local_downgrade",
        };
        this.emit("video:downgraded", state);
        this.emit("video:state", state);
        return state;
    };

    downgradeToAudio = () => this.disableVideo();

    /**
     * Toggle call mode between audio and video mid-call
     * @param {boolean} [enable] Explicit target state; toggles if omitted
     */
    toggleVideo = (enable) => {
        const target = enable !== undefined ? Boolean(enable) : !this.isVideo;
        return target ? this.enableVideo() : this.disableVideo();
    };

    /**
     * Accept a remote peer's video upgrade request mid-call
     */
    acceptVideoUpgrade = (peerJid) => {
        if (this.#ended) return;
        const jid = peerJid || this.peer?.lidJid || this.peer?.pnJid || "";
        this.#pendingRemoteVideoUpgrade = false;
        this.isVideo = true;
        this.#videoPaused = false;
        this.#localVideoEnabled = true;
        this.#remoteVideoEnabled = true;
        try { this.engine?.acceptPeerVideo?.(jid); } catch {}
        try { this.engine?.requestVideoUpgrade?.(); } catch {}
        try { this.engine?.setVideoMute?.(false); } catch {}
        try { this.engine?.videoStreamResume?.(); } catch {}
        try { this.engine?.broadcastVideoState?.(); } catch {}
        const state = {
            isVideo: true,
            localVideoEnabled: true,
            remoteVideoEnabled: true,
            paused: false,
            mode: "video",
            source: "remote_accepted",
        };
        this.emit("video:upgraded", state);
        this.emit("video:state", state);
        return state;
    };

    /**
     * Reject a remote peer's video upgrade request and keep the call audio-only
     */
    rejectVideoUpgrade = () => {
        if (this.#ended) return;
        this.#pendingRemoteVideoUpgrade = false;
        this.isVideo = false;
        this.#videoPaused = true;
        this.#localVideoEnabled = false;
        this.#remoteVideoEnabled = false;
        try { this.engine?.setVideoMute?.(true); } catch {}
        try { this.engine?.videoStreamPause?.(); } catch {}
        try { this.engine?.broadcastVideoState?.(); } catch {}
        try { this.engine?.resetVideoUplink?.(); } catch {}
        const info = {
            callId: this.callId,
            isVideo: false,
            mode: "audio",
            source: "remote_rejected",
        };
        this.emit("video:upgrade_rejected", info);
        return info;
    };

    /** @internal */
    _syncVideoState = ({ remoteVideo, localVideo, upgradeRequested, upgradeCancelled, source = "wasm" } = {}) => {
        if (upgradeCancelled && this.#pendingRemoteVideoUpgrade) {
            this.#pendingRemoteVideoUpgrade = false;
            this.emit("video:upgrade_cancelled", {
                callId: this.callId,
                peer: this.peer,
                source,
            });
        }

        // When currently in an audio-only call and remote side requests/sends video,
        // prompt the local user via `video:upgrade_request` instead of auto-upgrading silently.
        if (!this.isVideo && !this.#localVideoEnabled && (upgradeRequested || remoteVideo === true)) {
            if (!this.#pendingRemoteVideoUpgrade) {
                this.#pendingRemoteVideoUpgrade = true;
                this.emit("video:upgrade_request", {
                    callId: this.callId,
                    from: this.peer?.pnJid || this.peer?.phoneNumber || "",
                    peer: this.peer,
                    source,
                });
            }
            return;
        }

        let changed = false;
        if (remoteVideo !== undefined && Boolean(remoteVideo) !== this.#remoteVideoEnabled) {
            this.#remoteVideoEnabled = Boolean(remoteVideo);
            changed = true;
        }
        if (localVideo !== undefined && Boolean(localVideo) !== this.#localVideoEnabled) {
            this.#localVideoEnabled = Boolean(localVideo);
            changed = true;
        }
        if (this.#localVideoEnabled && !this.isVideo) {
            this.isVideo = true;
            this.#pendingRemoteVideoUpgrade = false;
            changed = true;
        }
        if (upgradeRequested && !this.isVideo && !this.#pendingRemoteVideoUpgrade) {
            this.#pendingRemoteVideoUpgrade = true;
            this.emit("video:upgrade_request", {
                callId: this.callId,
                from: this.peer?.pnJid || this.peer?.phoneNumber || "",
                peer: this.peer,
                source,
            });
        }
        if (changed) {
            this.emit("video:state", {
                isVideo: this.isVideo,
                localVideoEnabled: this.#localVideoEnabled,
                remoteVideoEnabled: this.#remoteVideoEnabled,
                paused: this.#videoPaused,
                mode: this.isVideo ? "video" : "audio",
                source,
            });
        }
    };

    get isVideoPaused() {
        return this.#videoPaused;
    }

    setVideoFps = (fps) => {
        this.#videoFps = Math.max(1, Math.min(30, Number(fps) || 15));
    };

    setVadOptions = (options = {}) => {
        if (options.thresholdDbfs !== undefined) this.#vadThresholdDbfs = Number(options.thresholdDbfs);
        if (options.silenceTimeoutMs !== undefined) this.#vadSilenceTimeoutMs = Number(options.silenceTimeoutMs);
        if (options.speechDebounceFrames !== undefined) this.#vadSpeechDebounceFrames = Number(options.speechDebounceFrames);
        if (options.enabled !== undefined) this.#vadEnabled = !!options.enabled;
    };

    getStats = () => {
        const now = Date.now();
        const deltaSeconds = Math.max(0.1, (now - this.#lastStatsTime) / 1000);
        const relayStats = this.#relay?.getStats?.() || {};
        const activeRelay = relayStats.connections?.find?.(c => c.state === "open") || relayStats.connections?.[0];

        const currentRxBytes = relayStats.receivedBytes || this.#bytesReceived;
        const currentTxBytes = relayStats.sentBytes || this.#bytesSent;

        const downlinkBps = Math.round(((currentRxBytes - this.#lastStatsRxBytes) * 8) / deltaSeconds);
        const uplinkBps = Math.round(((currentTxBytes - this.#lastStatsTxBytes) * 8) / deltaSeconds);

        this.#lastStatsRxBytes = currentRxBytes;
        this.#lastStatsTxBytes = currentTxBytes;
        this.#lastStatsTime = now;

        const connTs = this.#connectedTimestamp;
        const talkDurationSeconds = connTs ? Math.max(0, Math.round((now - connTs) / 1000)) : 0;

        return {
            callId: this.callId,
            state: this.#state,
            isVideo: Boolean(this.isVideo),
            isSharingScreen: this.isSharingScreen,
            activeScreenMonitor: this.#activeScreenMonitor,
            isRecording: this.isRecording,
            recordingPath: this.#recordingPath,
            talkDurationSeconds,
            rttMs: activeRelay?.rttMs || null,
            packetsSent: this.#packetsSent,
            packetsReceived: this.#packetsReceived,
            videoFramesSent: this.#videoFramesSent,
            videoFramesReceived: this.#videoFramesReceived,
            droppedPackets: relayStats.droppedPackets || 0,
            bytesSent: currentTxBytes,
            bytesReceived: currentRxBytes,
            uplinkBps,
            downlinkBps,
            isSpeaking: this.#isSpeaking,
            audioFeeder: this.#feeder?.getStats?.() || null
        };
    };

    getTelemetry = () => {
        return this.telemetry || this.#buildTelemetry("in_progress");
    };

    #buildTelemetry = (endReason) => {
        const now = this.#endedTimestamp || Date.now();
        const offerTs = this.#offerTimestamp;
        const ringTs = this.#ringingTimestamp;
        const connTs = this.#connectedTimestamp;
        const timeToRingMs = ringTs ? ringTs - offerTs : null;
        const timeToAnswerMs = connTs ? connTs - offerTs : null;
        const talkDurationSeconds = connTs ? Math.max(0, Math.round((now - connTs) / 1000)) : 0;
        const totalDurationSeconds = Math.max(0, Math.round((now - offerTs) / 1000));

        const totalAudioFrames = this.#speechFrames + this.#silenceFrames;
        const speechRatio = totalAudioFrames > 0 ? Number((this.#speechFrames / totalAudioFrames).toFixed(2)) : 0;
        const avgVolumeDbfs = this.#speechFrames > 0 ? Number((this.#sumVolumeDbfs / this.#speechFrames).toFixed(1)) : -96;
        const peakVolumeDbfs = this.#peakVolumeDbfs > -96 ? Number(this.#peakVolumeDbfs.toFixed(1)) : -96;

        const relayStats = this.#relay?.getStats?.() || {};
        const activeRelay = relayStats.connections?.find?.(c => c.state === "open") || relayStats.connections?.[0];

        return {
            callId: this.callId,
            direction: this.direction,
            peer: this.peer || { phoneNumber: "", pnJid: "", lidJid: "" },
            caller: this.caller || { pnJid: "", lidJid: "", displayName: "" },
            timing: {
                offerTimestamp: offerTs,
                ringingTimestamp: ringTs,
                connectedTimestamp: connTs,
                endedTimestamp: now,
                timeToRingMs,
                timeToAnswerMs,
                talkDurationSeconds,
                totalDurationSeconds
            },
            status: {
                finalState: "ended",
                endReason: endReason || "hangup",
                answered: !!connTs
            },
            audioMetrics: {
                sampleRate: 16000,
                channels: 1,
                frameDurationMs: 20,
                samplesPerChunk: 320,
                packetsReceived: this.#packetsReceived,
                packetsSent: this.#packetsSent,
                bytesReceived: this.#bytesReceived,
                bytesSent: this.#bytesSent,
                voiceActivity: {
                    avgVolumeDbfs,
                    peakVolumeDbfs,
                    speechFrames: this.#speechFrames,
                    silenceFrames: this.#silenceFrames,
                    speechRatio
                }
            },
            networkMetrics: {
                transport: "TURN/STUN Relay",
                relayServer: activeRelay?.relay || "edgeray.wt.whatsapp.com",
                iceRttMs: activeRelay?.rttMs || null,
                droppedPackets: relayStats.droppedPackets || 0,
                bytesReceived: relayStats.receivedBytes || this.#bytesReceived,
                bytesSent: relayStats.sentBytes || this.#bytesSent
            }
        };
    };
}
/** Top-level client. Connects to WhatsApp and lets you place calls. */
export class VoipClient {
    #config;
    #engine = null;
    #relay = null;
    #signaling = null;
    #sock = null;
    #activeCall = null;
    #baileys = null;
    #logger = null;
    #log;
    #enableLogs = false;
    // Capture state populated when WASM negotiates audio params
    #capturePtr = 0;
    #captureChunkBytes = 0;
    #captureSampleRate = 16000;
    #captureChannels = 1;
    #captureFramesPerChunk = 320;
    #feeder = null;
    constructor(config) {
        this.#config = config;
        this.#logger = config?.logger ?? null;
        const voipLogger = createVoipLogger(config, "voip-client");
        this.#log = voipLogger.log;
        this.#enableLogs = voipLogger.enabled;
    }
    /** Connect to WhatsApp and bring up the WASM VoIP stack. */
    connect = async () => {
        this.#baileys = await loadBaileys();
        const useMultiFileAuthState = this.#baileys.useMultiFileAuthState || this.#baileys.default?.useMultiFileAuthState;
        const makeSocket = this.#baileys.default?.default || this.#baileys.default || this.#baileys.makeWASocket || this.#baileys;
        const DisconnectReason = this.#baileys.DisconnectReason || this.#baileys.default?.DisconnectReason;
        const authDir = resolve(this.#config.authDir);
        const { state, saveCreds } = await useMultiFileAuthState(authDir);
        const silentLogger = {
            level: "silent",
            child: () => silentLogger,
            trace: () => { },
            debug: () => { },
            info: () => { },
            warn: () => { },
            error: () => { },
            fatal: () => { },
        };
        const createSocket = () => makeSocket({
            auth: state,
            emitOwnEvents: true,
            logger: silentLogger,
        });
        // Connect with auto-reconnect on the post-QR 515 stream-error path.
        await new Promise((resolveOpen, rejectOpen) => {
            let opened = false;
            let retries = 0;
            const maxRetries = 5;
            const connectSocket = () => {
                this.#sock = createSocket();
                this.#sock.ev.on("creds.update", saveCreds);
                process.removeAllListeners("uncaughtException");
                process.on("uncaughtException", (err) => {
                    const code = err?.output?.statusCode ?? err?.data?.attrs?.code;
                    if ((code === 515 || code === "515") && !opened && retries < maxRetries) {
                        retries += 1;
                        setTimeout(connectSocket, 1500);
                    }
                    else if (!opened) {
                        rejectOpen(err);
                    }
                });
                this.#sock.ev.on("connection.update", (update) => {
                    if (update.qr) {
                        this.#config.onQr?.(update.qr);
                        void import("qrcode-terminal")
                            .then((qrt) => (qrt.default ?? qrt).generate(update.qr, { small: true }))
                            .catch(() => {
                            console.log("Scan this QR code in WhatsApp > Linked Devices:");
                            console.log(update.qr);
                        });
                    }
                    this.#config.onConnectionUpdate?.(update);
                    if (update.connection === "open") {
                        opened = true;
                        process.removeAllListeners("uncaughtException");
                        resolveOpen();
                        return;
                    }
                    if (update.connection === "close" && !opened) {
                        const statusCode = update.lastDisconnect?.error?.output?.statusCode;
                        const shouldReconnect = statusCode === 515 || statusCode === DisconnectReason?.restartRequired;
                        if (shouldReconnect && retries < maxRetries) {
                            retries += 1;
                            setTimeout(connectSocket, 1000);
                        }
                        else {
                            rejectOpen(update.lastDisconnect?.error ?? new Error("socket closed before open"));
                        }
                    }
                });
            };
            connectSocket();
        });
        this.#signaling = new SignalingBridge({ sock: this.#sock, logger: this.#logger, enableLogs: this.#enableLogs });
        await this.#signaling.init();
        this.#relay = new RelayRtcTransport({
            logger: this.#logger,
            enableLogs: this.#enableLogs,
            onTransportMessage: (data, ip, port) => this.#engine?.handleOnTransportMessage(data, ip, port),
            onIceRtt: (rttMs, ip, port) => this.#engine?.updateIceRtt(rttMs, ip, port),
            onRelayConnected: (ip, port) => this.#engine?.markRelayConnected(ip, port),
        });
        this.#engine = new WasmEngine({
            logger: this.#logger,
            enableLogs: this.#enableLogs,
            poolSize: this.#config?.poolSize,
            options: this.#config?.wasmOptions,
            callbacks: {
                onLog: this.#enableLogs ? (level, msg) => (this.#log[level] || this.#log.log)(`[VoIP-WASM ${level}] ${msg}`) : undefined,
                onSignalingXmpp: (peerJid, callId, xmlPayload) => this.#signaling.sendSignaling(peerJid, callId, xmlPayload),
                onCallEvent: (eventType, eventData) => this.#handleCallEvent(eventType, eventData),
                sendDataToRelay: (data, ip, port) => {
                    this.#log.log(`[VoIP sendDataToRelay] ${data?.byteLength || 0} bytes to ${ip}:${port}`);
                    return this.#relay.send(data, ip, port);
                },
                onAudioCaptureInit: (config) => this.#handleAudioCaptureInit(config),
                onAudioCaptureStart: () => this.#handleAudioCaptureStart(),
                onAudioCaptureStop: () => this.#handleAudioCaptureStop(),
                onAudioPlaybackData: (audioData) => this.#activeCall?._emitAudio(audioData),
                onVideoFrame: (videoData) => {
                    if (this.#activeCall && !this.#activeCall.isVideo) {
                        this.#activeCall._syncVideoState({ remoteVideo: true, upgradeRequested: true, source: "remote_frame" });
                    } else if (this.#activeCall && !this.#activeCall.isRemoteVideoEnabled) {
                        this.#activeCall._syncVideoState({ remoteVideo: true, source: "remote_frame" });
                    }
                    this.#activeCall?._emitVideo(videoData);
                },
                onVideoCaptureStart: (data) => {
                    this.#log.log(`[VoIP-Engine] onVideoCaptureStart:`, data);
                    if (this.#activeCall) {
                        this.#activeCall._syncVideoState({ localVideo: true, source: data?.isAVUpgrade ? "wasm_av_upgrade" : "wasm_capture_start" });
                    }
                },
                onVideoCaptureStop: () => {
                    this.#log.log(`[VoIP-Engine] onVideoCaptureStop`);
                },
                cryptoHkdf: computeHkdf,
                hmacSha256: computeHmacSha256,
            },
        });
        await this.#engine.initialize();
        this.#signaling.attachEngine(this.#engine);
        this.#signaling.attachRelay(this.#relay);
        const selfPnJid = this.#sock.authState.creds.me?.id;
        const selfLidJid = this.#sock.authState.creds.me?.lid;
        this.#engine.initVoipStack(selfPnJid, toBareJid(selfPnJid), selfLidJid);
        await this.#engine.waitForVoipStackReady();
        try {
            this.#engine.updateNetworkMedium(2, 0);
        }
        catch { }
        this.#sock.ws.on("CB:call", (node) => {
            const children = Array.isArray(node?.content) ? node.content : [];
            const tags = children.map(c => c?.tag).join(", ");
            this.#log.log(`[VoIP-Client CB:call] Stanza from=${node.attrs?.from} tags=[${tags}]`);
            const isHangup = children.some(c => c?.tag === "terminate" || c?.tag === "reject");
            if (isHangup) {
                this.#activeCall?._forceEnd("remote_hangup");
            }
            if (children.some(c => c?.tag === "accept")) {
                this.#log.log("[VoIP-Client] Inbound <accept> detected! Transitioning activeCall to AcceptReceived (5)...");
                this.#activeCall?._updateState(CallState.AcceptReceived);
            } else if (children.some(c => c?.tag === "preaccept")) {
                this.#activeCall?._updateState(CallState.PreacceptReceived);
            }
            this.#signaling.processIncomingCall(node, this.#engine, this.#activeCall?.callId ?? "");
        });
        this.#sock.ev.on("call", (calls) => {
            for (const c of calls) {
                this.#log.log(`[VoIP-Client ev:call] status=${c.status} id=${c.id} from=${c.from}`);
                if (c.status === "terminate" || c.status === "reject") {
                    this.#activeCall?._forceEnd("remote_hangup");
                }
            }
        });
        this.#sock.ws.on("CB:receipt", (node) => {
            if (!isCallReceiptNode(node))
                return;
            this.#signaling.processIncomingReceipt(node, this.#engine, this.#activeCall?.callId ?? "");
        });
    };
    get sock() {
        return this.#sock;
    }
    /** Place an outbound voice call. */
    call = async (phoneNumber, opts = {}) => {
        if (!this.#engine || !this.#signaling)
            throw new Error("Not connected. Call connect() first.");
        if (this.#activeCall)
            throw new Error("A call is already active.");
        const targetNumber = phoneNumber.replace(/\D/g, "");
        let targetPnJid = `${targetNumber}@s.whatsapp.net`;
        try {
            const waResults = await this.#sock.onWhatsApp(targetNumber);
            if (waResults && waResults[0]?.exists && waResults[0]?.jid) {
                targetPnJid = waResults[0].jid;
                this.#log.log(`[VoIP-Client] Destination verified via onWhatsApp: ${targetPnJid}`);
            }
        } catch {}
        const durationMs = opts.durationMs ?? 120_000;
        const audioSource = opts.audioSource ?? "silence";
        const isVideo = opts.isVideo ?? false;
        const peerLid = await this.#signaling.resolveLid(targetPnJid);
        if (!peerLid)
            throw new Error(`Could not resolve LID for ${targetPnJid}`);
        for (const jid of [targetPnJid, peerLid]) {
            try {
                await this.#sock.presenceSubscribe(jid);
            }
            catch { }
        }
        await new Promise((r) => setTimeout(r, 750));
        const peerDeviceJids = await this.#signaling.discoverPeerDevices(peerLid);
        const deviceList = peerDeviceJids.length ? peerDeviceJids : [toBareJid(peerLid)];
        await this.#signaling.ensureSessionsForPeers(deviceList);
        await new Promise((r) => setTimeout(r, 500));
        await this.#signaling.issueTcToken(peerLid);
        const tcToken = await this.#signaling.ensureTcToken(peerLid, targetPnJid);
        const callId = ("00" + randomBytes(16).toString("hex").slice(2)).toUpperCase();
        try { this.#engine?.resetVideoUplink?.(); } catch {}
        const call = new ActiveCall(callId, this.#engine, durationMs, isVideo);
        call._audioSource = audioSource;
        call.peer = { phoneNumber, pnJid: targetPnJid, lidJid: peerLid };
        call.caller = { pnJid: this.#sock?.user?.id ? toBareJid(this.#sock.user.id) : null, lidJid: this.#sock?.user?.lid || null, displayName: this.#sock?.user?.name || "Unity Chat" };
        call._setRelay(this.#relay);
        if (this.#feeder) call._setFeeder(this.#feeder);
        this.#activeCall = call;
        this.#signaling.registerOutboundCall(callId, peerLid, targetPnJid);
        call.on("connected", () => {
            if (!this.#feeder) {
                this.#handleAudioCaptureStart();
            }
            if (isVideo) {
                startVideoHeartbeat();
            }
        });
        call.on("audio_tx", (pcm) => {
            this.#feeder?.pushChunk(pcm);
        });

        const initQt = [0, 1, 2, 3].includes(Number(opts?.videoQuarterTurn)) ? Number(opts.videoQuarterTurn) : 0;
        const initW = Math.max(16, Math.trunc(Number(opts?.videoWidth) || 320));
        const initH = Math.max(16, Math.trunc(Number(opts?.videoHeight) || 240));
        if (isVideo) {
            this.#signaling?.setDefaultVideoOrientation?.(initQt);
            this.#signaling?.setCallVideoOrientation?.(callId, initQt);
            const isPort = initQt === 1 || initQt === 3 || initW < initH;
            this.#engine?.setScreenSize?.(isPort ? 1080 : 1920, isPort ? 1920 : 1080);
        }

        let videoHeartbeatInterval = null;
        let lastManualVideoTime = 0;
        let hbW = initW;
        let hbH = initH;
        let hbOrient = initQt;
        let blackFrame = createBlackNv12Frame(hbW, hbH);

        const startVideoHeartbeat = () => {
            if (!isVideo || videoHeartbeatInterval) return;

            videoHeartbeatInterval = setInterval(() => {
                if (this.#activeCall !== call || (call.state !== CallState.Active && call.state !== CallState.AcceptReceived)) {
                    if (call.state === CallState.Idle || call.state === CallState.Ending) {
                        clearInterval(videoHeartbeatInterval);
                        videoHeartbeatInterval = null;
                    }
                    return;
                }
                if (Date.now() - lastManualVideoTime > 250) {
                    this.#engine?.pushVideoFrame(blackFrame, hbW, hbH, 15, 0, hbOrient);
                }
            }, 66);
        };

        call.on("video_tx", ({ frameBuffer, width, height, orientation = 0 }) => {
            if ((call.state !== CallState.Active && call.state !== CallState.AcceptReceived) || call.isVideoPaused) return;
            lastManualVideoTime = Date.now();
            hbOrient = orientation;
            if (width > 0 && height > 0 && (width !== hbW || height !== hbH)) {
                hbW = width;
                hbH = height;
                blackFrame = createBlackNv12Frame(hbW, hbH);
            }
            this.#engine?.pushVideoFrame(frameBuffer, width, height, 15, 0, orientation);
            call._emitVideoOut?.({ frameBuffer, width, height, orientation });
        });
        call.on("ended", async () => {
            if (callId) this.#signaling?.unregisterCall?.(callId);
            if (videoHeartbeatInterval) {
                clearInterval(videoHeartbeatInterval);
                videoHeartbeatInterval = null;
            }
            this.#handleAudioCaptureStop(true);
            try { this.#engine?.resetVideoUplink?.(); } catch {}
            try { this.#engine?.endCall(0, false); } catch {}
            await this.#relay?.closeAll?.();
            if (this.#activeCall === call) {
                this.#activeCall = null;
            }
        });
        this.#engine.startCall({
            peerJid: peerLid,
            peerPn: targetPnJid,
            peerList: deviceList,
            callId,
            isVideo,
            isLidCall: true,
            isFromDialer: false,
            extraData: tcToken,
        });
        return call;
    };
    /** Tear down the WhatsApp socket and release resources. */
    disconnect = () => {
        this.#activeCall?._forceEnd("disconnect");
        this.#activeCall = null;
        this.#relay?.closeAll();
        this.#engine?.destroy();
        this.#sock?.end?.();
        this.#engine = null;
        this.#relay = null;
        this.#signaling = null;
        this.#sock = null;
    };
    get sock() { return this.#sock; }
    get activeCall() { return this.#activeCall; }
    clearActiveCall = async () => {
        this.#handleAudioCaptureStop(true);
        try { this.#engine?.resetVideoUplink?.(); } catch {}
        try { this.#engine?.endCall(0, false); } catch {}
        await this.#relay?.closeAll?.();
        this.#activeCall = null;
    };
    // ─── private ──────────────────────────────────────────────────────────────
    #handleCallEvent = (eventType, eventData) => {
        this.#log.log(`[VoIP onCallEvent] type=${eventType} data=${eventData ? eventData.substring(0, 140) : "null"}`);
        if (eventType === 16 && eventData) {
            try {
                const parsed = JSON.parse(eventData);
                const info = parsed.call_info ?? parsed.callInfo ?? {};
                const callState = Number(info.call_state ?? info.callState ?? 0);
                const stateName = Object.keys(CallState).find(k => CallState[k] === callState) || ("Unknown(" + callState + ")");
                this.#log.log(`[VoIP State] call_state -> ${callState} (${stateName})`);
                this.#activeCall?._updateState(callState);
            }
            catch { }
        }
        else if (eventType === 156 && eventData) {
            try {
                this.#log.log(`[VoIP] Relay list update received (event 156)! Updating relay transport...`);
                const update = JSON.parse(eventData);
                this.#relay?.updateRelayList(update);
            }
            catch (err) {
                this.#log.error(`[VoIP] Error processing event 156:`, err);
            }
        }
        else if (eventType === 2) {
            this.#log.log(`[VoIP] Remote end received (event 2)`);
            this.#activeCall?._forceEnd("remote_end");
        }
    };
    #handleAudioCaptureInit = (config) => {
        if (!this.#engine)
            return;
        this.#captureSampleRate = config.sampleRate || 16000;
        this.#captureChannels = config.channels || 1;
        this.#captureFramesPerChunk = config.framesPerChunk || 320;
        const chunkSamples = this.#captureFramesPerChunk * this.#captureChannels;
        this.#captureChunkBytes = chunkSamples * Float32Array.BYTES_PER_ELEMENT;
        this.#capturePtr = this.#engine.malloc(this.#captureChunkBytes);
    };
    #handleAudioCaptureStart = () => {
        if (!this.#engine)
            return;
        if (!this.#capturePtr) {
            const chunkSamples = (this.#captureFramesPerChunk || 320) * (this.#captureChannels || 1);
            this.#captureChunkBytes = chunkSamples * Float32Array.BYTES_PER_ELEMENT;
            this.#capturePtr = this.#engine.malloc(this.#captureChunkBytes);
        }
        if (!this.#capturePtr)
            return;
        const audioSource = this.#activeCall?._audioSource ?? "silence";
        if (this.#feeder) {
            this.#log.log(`[VoIP] AudioFeeder already running, keeping active`);
            return;
        }
        this.#feeder = new AudioFeeder(this.#captureSampleRate || 16000, this.#captureChannels || 1, this.#captureFramesPerChunk || 320, (chunk) => {
            this.#activeCall?._emitAudioOut?.(chunk);
            if (this.#engine && this.#capturePtr)
                this.#engine.sendAudioData(chunk, this.#capturePtr);
        }, audioSource);
        this.#activeCall?._setFeeder(this.#feeder);
        this.#feeder.start();
        this.#log.log(`[VoIP] AudioFeeder uplink running (source: ${audioSource})`);
    };
    #handleAudioCaptureStop = (force = false) => {
        if (!force && this.#activeCall && this.#activeCall.state !== CallState.Idle && this.#activeCall.state !== CallState.Ending) {
            this.#log.log(`[VoIP] Ignoring stopCaptureJS while call is in progress! (callId: ${this.#activeCall.callId})`);
            return;
        }
        this.#log.log("[VoIP] AudioFeeder stopped");
        this.#feeder?.stop();
        this.#feeder = null;
        // Keep this.#capturePtr allocated for reuse across calls
    };
}


/**
 * VoipEngine — Attached directly to a live WaSockets instance (makeWASocket).
 * Shares the socket's connection, signal sessions, auth state, and message queue.
 */
export class VoipEngine {
    #sock;
    #options;
    #engine = null;
    #relay = null;
    #signaling = null;
    #activeCall = null;
    #capturePtr = 0;
    #captureChunkBytes = 0;
    #captureSampleRate = 16000;
    #captureChannels = 1;
    #captureFramesPerChunk = 320;
    #feeder = null;
    #initPromise = null;
    #destroyed = false;
    #cachedOfferNodes = new Map();
    #offerVideoByCallId = new Map();
    #pendingCallStanzas = [];
    #emittedOfferIds = new Set();
    #wsCallHandler = null;
    #wsReceiptHandler = null;
    #evCallHandler = null;
    #logger = null;
    #log;
    #enableLogs = false;

    constructor(sock, options = {}) {
        this.#sock = sock;
        this.#options = options;
        if (options?.cachedOfferNodes instanceof Map) {
            this.#cachedOfferNodes = options.cachedOfferNodes;
        }
        if (Array.isArray(options?.pendingCallStanzas)) {
            this.#pendingCallStanzas = options.pendingCallStanzas;
        }
        if (options?.emittedOfferIds instanceof Set) {
            this.#emittedOfferIds = options.emittedOfferIds;
        }
        this.#logger = options?.logger ?? sock?.logger ?? null;
        const voipLogger = createVoipLogger({
            logger: this.#logger,
            enableLogs: options?.enableLogs,
        }, "voip-engine");
        this.#log = voipLogger.log;
        this.#enableLogs = voipLogger.enabled;
    }

    init = async () => {
        if (this.#initPromise) return this.#initPromise;
        this.#initPromise = this.#doInit();
        return this.#initPromise;
    };

    #doInit = async () => {
        if (!this.#sock.authState?.creds?.me) {
            await new Promise((resolve) => {
                if (this.#sock.authState?.creds?.me) return resolve();
                const check = () => {
                    if (this.#sock.authState?.creds?.me) {
                        this.#sock.ev.off("connection.update", check);
                        resolve();
                    }
                };
                this.#sock.ev.on("connection.update", check);
            });
        }

        this.#signaling = new SignalingBridge({ sock: this.#sock, logger: this.#logger, enableLogs: this.#enableLogs });
        await this.#signaling.init();

        this.#relay = new RelayRtcTransport({
            logger: this.#logger,
            enableLogs: this.#enableLogs,
            onTransportMessage: (data, ip, port) => this.#engine?.handleOnTransportMessage(data, ip, port),
            onIceRtt: (rttMs, ip, port) => this.#engine?.updateIceRtt(rttMs, ip, port),
            onRelayConnected: (ip, port) => this.#engine?.markRelayConnected(ip, port),
        });

        this.#engine = new WasmEngine({
            logger: this.#logger,
            enableLogs: this.#enableLogs,
            poolSize: this.#options?.poolSize,
            options: this.#options?.wasmOptions,
            callbacks: {
                onLog: this.#enableLogs ? (level, msg) => (this.#log[level] || this.#log.log)(`[VoIP-WASM ${level}] ${msg}`) : undefined,
                onSignalingXmpp: (peerJid, callId, xmlPayload) => this.#signaling.sendSignaling(peerJid, callId, xmlPayload),
                onCallEvent: (eventType, eventData) => this.#handleCallEvent(eventType, eventData),
                sendDataToRelay: (data, ip, port) => {
                    this.#log.log(`[VoIP sendDataToRelay] ${data?.byteLength || 0} bytes to ${ip}:${port}`);
                    return this.#relay.send(data, ip, port);
                },
                onAudioCaptureInit: (config) => this.#handleAudioCaptureInit(config),
                onAudioCaptureStart: () => this.#handleAudioCaptureStart(),
                onAudioCaptureStop: () => this.#handleAudioCaptureStop(),
                onAudioPlaybackData: (audioData) => this.#activeCall?._emitAudio(audioData),
                onVideoFrame: (videoData) => {
                    if (this.#activeCall && !this.#activeCall.isVideo) {
                        this.#activeCall._syncVideoState({ remoteVideo: true, upgradeRequested: true, source: "remote_frame" });
                    } else if (this.#activeCall && !this.#activeCall.isRemoteVideoEnabled) {
                        this.#activeCall._syncVideoState({ remoteVideo: true, source: "remote_frame" });
                    }
                    this.#activeCall?._emitVideo(videoData);
                },
                onVideoCaptureStart: (data) => {
                    this.#log.log(`[VoIP-Engine] onVideoCaptureStart:`, data);
                    if (this.#activeCall) {
                        this.#activeCall._syncVideoState({ localVideo: true, source: data?.isAVUpgrade ? "wasm_av_upgrade" : "wasm_capture_start" });
                    }
                },
                onVideoCaptureStop: () => {
                    this.#log.log(`[VoIP-Engine] onVideoCaptureStop`);
                },
                cryptoHkdf: computeHkdf,
                hmacSha256: computeHmacSha256,
            },
        });

        await this.#engine.initialize();
        this.#signaling.attachEngine(this.#engine);
        this.#signaling.attachRelay(this.#relay);

        const selfPnJid = this.#sock.authState.creds.me?.id;
        const selfLidJid = this.#sock.authState.creds.me?.lid;
        this.#engine.initVoipStack(selfPnJid, toBareJid(selfPnJid), selfLidJid);
        await this.#engine.waitForVoipStackReady();

        try {
            this.#engine.updateNetworkMedium(2, 0);
        } catch {}

        if (this.#sock.ws) {
            this.#wsCallHandler = (node) => {
                const children = Array.isArray(node?.content) ? node.content : [];
                const tags = children.map(c => c?.tag).join(", ");
                this.#log.log("[VoIP-Engine CB:call] Stanza tags: [" + tags + "]");

                const offerChild = children.find(c => c?.tag === "offer");
                const offerId = offerChild?.attrs?.["call-id"] || offerChild?.attrs?.call_id;
                if (offerId) {
                    const normOfferId = String(offerId).toLowerCase();
                    this.#cachedOfferNodes.set(String(offerId), node);
                    this.#cachedOfferNodes.set(normOfferId, node);
                    if (detectVideoInNode(offerChild) || detectVideoInNode(node)) {
                        this.#offerVideoByCallId.set(String(offerId), true);
                        this.#offerVideoByCallId.set(normOfferId, true);
                    }
                }
                const videoStateChild = children.find(c => c?.tag === "video" || c?.tag === "video_state");
                if (videoStateChild && this.#activeCall) {
                    const vState = String(videoStateChild.attrs?.state || videoStateChild.attrs?.video_state || "").toLowerCase();
                    if (vState === "upgrade_request" || vState === "request" || (!this.#activeCall.isVideo && (vState === "" || vState === "on" || vState === "enabled" || vState === "1" || videoStateChild.tag === "video"))) {
                        this.#activeCall._syncVideoState({ remoteVideo: true, upgradeRequested: true, source: "xmpp_video_upgrade" });
                    } else if (vState === "upgrade_cancel" || vState === "cancel" || vState === "upgrade_reject" || vState === "reject") {
                        this.#activeCall._syncVideoState({ remoteVideo: false, upgradeCancelled: true, source: "xmpp_video_cancel" });
                    } else if (vState === "on" || vState === "enabled" || vState === "1") {
                        this.#activeCall._syncVideoState({ remoteVideo: true, source: "xmpp_video_on" });
                    } else if (vState === "off" || vState === "disabled" || vState === "0" || vState === "stopped") {
                        this.#activeCall._syncVideoState({ remoteVideo: false, upgradeCancelled: true, source: "xmpp_video_off" });
                    }
                }
                
                const hangupChild = children.find(c => c?.tag === "terminate" || c?.tag === "reject");
                if (hangupChild && this.#activeCall) {
                    const stanzaCallId = String(hangupChild.attrs?.["call-id"] || hangupChild.attrs?.call_id || node.attrs?.id || "");
                    const fromJid = String(node.attrs?.from || "");
                    const myPn = this.#sock.authState?.creds?.me?.id?.split(":")[0];
                    const myLid = this.#sock.authState?.creds?.me?.lid?.split(":")[0];
                    const isFromSelf = (myPn && fromJid.includes(myPn)) || (myLid && fromJid.includes(myLid));
                    
                    if (!isFromSelf && (!stanzaCallId || stanzaCallId.toLowerCase() === this.#activeCall.callId.toLowerCase())) {
                        this.#log.log("[VoIP-Engine CB:call] Hangup received for active call! Forcing call end.");
                        this.#activeCall._forceEnd("remote_hangup");
                    }
                }
                if (children.some(c => c?.tag === "accept")) {
                    this.#log.log("[VoIP-Engine] Inbound <accept> detected! Transitioning activeCall to AcceptReceived (5)...");
                    this.#activeCall?._updateState(CallState.AcceptReceived);
                } else if (children.some(c => c?.tag === "preaccept")) {
                    this.#activeCall?._updateState(CallState.PreacceptReceived);
                }
                this.#signaling.processIncomingCall(node, this.#engine, this.#activeCall?.callId ?? "");
            };
            this.#sock.ws.on("CB:call", this.#wsCallHandler);

            this.#wsReceiptHandler = (node) => {
                if (!isCallReceiptNode(node)) return;
                this.#signaling.processIncomingReceipt(node, this.#engine, this.#activeCall?.callId ?? "");
            };
            this.#sock.ws.on("CB:receipt", this.#wsReceiptHandler);
        }

        this.#evCallHandler = (calls) => {
            for (const c of calls) {
                this.#log.log(`[VoIP-Engine ev:call] status=${c.status} id=${c.id} from=${c.from}`);
                if (c.status === "terminate" || c.status === "reject") {
                    if (this.#activeCall && c.id && this.#activeCall.callId.toLowerCase() === c.id.toLowerCase()) {
                        this.#activeCall._forceEnd("remote_hangup");
                    }
                } else if (c.status === "offer") {
                    const normId = c.id ? String(c.id).toLowerCase() : "";
                    if (normId && this.#emittedOfferIds.has(normId)) continue;
                    if (normId) {
                        this.#emittedOfferIds.add(normId);
                        const expire = setTimeout(() => this.#emittedOfferIds.delete(normId), 60_000);
                        if (typeof expire.unref === "function") expire.unref();
                    }
                    const cachedNode = normId ? (this.#cachedOfferNodes.get(c.id) || this.#cachedOfferNodes.get(normId)) : null;
                    const offerIsVideo = Boolean(
                        c.isVideo ||
                        detectVideoInNode(c.infoNode) ||
                        detectVideoInNode(c.rawNode) ||
                        detectVideoInNode(cachedNode) ||
                        (normId && this.#offerVideoByCallId.get(normId))
                    );
                    if (offerIsVideo && normId) {
                        this.#offerVideoByCallId.set(String(c.id), true);
                        this.#offerVideoByCallId.set(normId, true);
                    }
                    const incomingCall = {
                        id: c.id,
                        callId: c.id,
                        from: c.from,
                        chatId: c.chatId,
                        isVideo: offerIsVideo,
                        isGroup: Boolean(c.isGroup),
                        date: c.date || new Date(),
                        rawNode: c.rawNode || cachedNode,
                        accept: async (opts = {}) => {
                            return this.acceptCall(c.id, c.from, { rawNode: c.rawNode || cachedNode, ...opts, isVideo: opts.isVideo ?? offerIsVideo });
                        },
                        reject: async (reason = 0) => {
                            return this.rejectCall(c.id, c.from, reason);
                        }
                    };
                    try {
                        this.#sock.ev.emit("call.received", incomingCall);
                    } catch (err) {
                        this.#log.error("[VoIP-Engine] Error emitting call.received:", err);
                    }
                }
            }
        };
        this.#sock.ev.on("call", this.#evCallHandler);

        // Replay any <call> stanzas buffered by makeVoipSocket while WASM was booting lazily
        if (this.#pendingCallStanzas.length > 0) {
            const buffered = this.#pendingCallStanzas.splice(0, this.#pendingCallStanzas.length);
            const cutoff = Date.now() - 60_000;
            for (const entry of buffered) {
                if (entry?.node && (!entry.ts || entry.ts >= cutoff)) {
                    try {
                        this.#wsCallHandler?.(entry.node);
                    } catch {}
                }
            }
        }
    };

    get activeCall() { return this.#activeCall; }
    get sock() { return this.#sock; }

    startCall = async (phoneNumber, opts = {}) => {
        await this.init();
        if (this.#activeCall) {
            this.#log.log(`[VoIP-Engine] Auto-clearing previous call (${this.#activeCall.callId}) before startCall...`);
            await this.clearActiveCall();
        }
        const targetNumber = phoneNumber.replace(/\D/g, "");
        let targetPnJid = `${targetNumber}@s.whatsapp.net`;
        try {
            const waResults = await this.#sock.onWhatsApp(targetNumber);
            if (waResults && waResults[0]?.exists && waResults[0]?.jid) {
                targetPnJid = waResults[0].jid;
                this.#log.log(`[VoIP-Client] Destination verified via onWhatsApp: ${targetPnJid}`);
            }
        } catch {}
        const durationMs = opts.durationMs ?? 120_000;
        const audioSource = opts.audioSource ?? "silence";
        const isVideo = opts.isVideo ?? false;

        const peerLid = await this.#signaling.resolveLid(targetPnJid);
        if (!peerLid) throw new Error(`Could not resolve LID for ${targetPnJid}`);

        for (const jid of [targetPnJid, peerLid]) {
            try { await this.#sock.presenceSubscribe(jid); } catch {}
        }
        await new Promise((r) => setTimeout(r, 750));

        const peerDeviceJids = await this.#signaling.discoverPeerDevices(peerLid);
        const deviceList = peerDeviceJids.length ? peerDeviceJids : [toBareJid(peerLid)];
        await this.#signaling.ensureSessionsForPeers(deviceList);
        await new Promise((r) => setTimeout(r, 500));

        await this.#signaling.issueTcToken(peerLid);
        const tcToken = await this.#signaling.ensureTcToken(peerLid, targetPnJid);

        const callId = ("00" + randomBytes(16).toString("hex").slice(2)).toUpperCase();
        const call = new ActiveCall(callId, this.#engine, durationMs, isVideo);
        call._audioSource = audioSource;
        call.peer = { phoneNumber: targetNumber, pnJid: targetPnJid, lidJid: peerLid };
        call.caller = { pnJid: this.#sock?.user?.id ? toBareJid(this.#sock.user.id) : null, lidJid: this.#sock?.user?.lid || null, displayName: this.#sock?.user?.name || "WaSockets" };
        call._setRelay(this.#relay);
        if (this.#feeder) call._setFeeder(this.#feeder);
        this.#activeCall = call;
        this.#signaling.registerOutboundCall(callId, peerLid, targetPnJid);

        // Emit events on sock.ev
        try {
            this.#sock.ev.emit("call.created", { callId, to: targetPnJid, isVideo });
        } catch {}
        call.on("ringing", () => {
            try { this.#sock.ev.emit("call.ringing", { callId, to: targetPnJid }); } catch {}
        });
        call.on("connected", () => {
            if (!this.#feeder) {
                this.#handleAudioCaptureStart();
            }
            if (call.isVideo) {
                startVideoHeartbeat();
            }
            try { this.#sock.ev.emit("call.connected", { callId, to: targetPnJid, isVideo: call.isVideo }); } catch {}
        });
        call.on("ended", (reason) => {
            try { this.#sock.ev.emit("call.ended", { callId, to: targetPnJid, reason }); } catch {}
        });

        call.on("audio_tx", (pcm) => {
            this.#feeder?.pushChunk(pcm);
        });

        const initQt = [0, 1, 2, 3].includes(Number(opts?.videoQuarterTurn)) ? Number(opts.videoQuarterTurn) : 0;
        const initW = Math.max(16, Math.trunc(Number(opts?.videoWidth) || 320));
        const initH = Math.max(16, Math.trunc(Number(opts?.videoHeight) || 240));
        if (isVideo) {
            this.#signaling?.setDefaultVideoOrientation?.(initQt);
            this.#signaling?.setCallVideoOrientation?.(callId, initQt);
            const isPort = initQt === 1 || initQt === 3 || initW < initH;
            this.#engine?.setScreenSize?.(isPort ? 1080 : 1920, isPort ? 1920 : 1080);
        }

        let videoHeartbeatInterval = null;
        let lastManualVideoTime = 0;
        let hbW = initW;
        let hbH = initH;
        let hbOrient = initQt;
        let blackFrame = createBlackNv12Frame(hbW, hbH);

        const stopVideoHeartbeat = () => {
            if (videoHeartbeatInterval) {
                clearInterval(videoHeartbeatInterval);
                videoHeartbeatInterval = null;
            }
        };

        const startVideoHeartbeat = () => {
            if (!call.isVideo || call.isVideoPaused || videoHeartbeatInterval) return;

            videoHeartbeatInterval = setInterval(() => {
                if (this.#activeCall !== call || !call.isVideo || call.isVideoPaused || (call.state !== CallState.Active && call.state !== CallState.AcceptReceived)) {
                    if (call.state === CallState.Idle || call.state === CallState.Ending || !call.isVideo || call.isVideoPaused) {
                        stopVideoHeartbeat();
                    }
                    return;
                }
                if (Date.now() - lastManualVideoTime > 250) {
                    this.#engine?.pushVideoFrame(blackFrame, hbW, hbH, 15, 0, hbOrient);
                }
            }, 66);
            videoHeartbeatInterval.unref?.();
        };

        call.on("video:state", ({ isVideo: vidOn, localVideoEnabled }) => {
            if (vidOn && localVideoEnabled !== false) {
                if (call.state === CallState.Active || call.state === CallState.AcceptReceived) {
                    startVideoHeartbeat();
                }
            } else {
                stopVideoHeartbeat();
            }
        });

        call.on("video_tx", ({ frameBuffer, width, height, orientation = 0 }) => {
            if ((call.state !== CallState.Active && call.state !== CallState.AcceptReceived) || call.isVideoPaused) return;
            lastManualVideoTime = Date.now();
            hbOrient = orientation;
            if (width > 0 && height > 0 && (width !== hbW || height !== hbH)) {
                hbW = width;
                hbH = height;
                blackFrame = createBlackNv12Frame(hbW, hbH);
            }
            this.#engine?.pushVideoFrame(frameBuffer, width, height, 15, 0, orientation);
            call._emitVideoOut?.({ frameBuffer, width, height, orientation });
        });
        call.on("ended", async () => {
            if (callId) this.#signaling?.unregisterCall?.(callId);
            stopVideoHeartbeat();
            this.#handleAudioCaptureStop(true);
            try { this.#engine?.resetVideoUplink?.(); } catch {}
            try { this.#engine?.endCall(0, false); } catch {}
            await this.#relay?.closeAll?.();
            if (this.#activeCall === call) {
                this.#activeCall = null;
            }
        });

        this.#engine.startCall({
            peerJid: peerLid,
            peerPn: targetPnJid,
            peerList: deviceList,
            callId,
            isVideo,
            isLidCall: true,
            isFromDialer: false,
            extraData: tcToken,
        });

        return call;
    };

    acceptCall = async (callId, from, opts = {}) => {
        await this.init();
        if (this.#activeCall && this.#activeCall.callId.toLowerCase() !== String(callId).toLowerCase()) {
            throw new Error(`A different call is already active (${this.#activeCall.callId}).`);
        }

        const normCallId = String(callId || "").toLowerCase();
        const offerNode = opts.rawNode || this.#cachedOfferNodes.get(callId) || this.#cachedOfferNodes.get(normCallId);
        const alreadyFed = this.#signaling?.hasProcessedOffer?.(callId);
        if (offerNode && !alreadyFed) {
            this.#log.log(`[VoIP-Engine] Ingesting offer stanza to WASM before acceptCall (${callId})...`);
            await this.#signaling.processIncomingCall(offerNode, this.#engine, callId);
        }
        await this.#signaling?.waitForQueue?.();

        const wasmCallVideo = extractCallInfoVideo(this.#engine?.getCallInfo?.());
        const detectedVideoOffer = Boolean(
            detectVideoInNode(offerNode) ||
            this.#offerVideoByCallId.get(callId) ||
            this.#offerVideoByCallId.get(normCallId) ||
            wasmCallVideo.isVideo
        );
        const isVideo = opts.audioOnly === true ? false : Boolean(opts.isVideo || detectedVideoOffer);
        const durationMs = opts.durationMs ?? 180_000;
        const audioSource = opts.audioSource ?? "live";

        const targetNumber = String(from || "").replace(/\D/g, "");
        const targetPnJid = from?.includes("@") ? from : `${targetNumber}@s.whatsapp.net`;

        let call = this.#activeCall;
        if (!call) {
            call = new ActiveCall(callId, this.#engine, durationMs, isVideo);
            call.direction = "inbound";
            call._audioSource = audioSource;
            call.peer = { phoneNumber: targetNumber, pnJid: targetPnJid };
            call.caller = { pnJid: this.#sock?.user?.id ? toBareJid(this.#sock.user.id) : null, lidJid: this.#sock?.user?.lid || null, displayName: this.#sock?.user?.name || "WaSockets" };
            call._setRelay(this.#relay);
            if (this.#feeder) call._setFeeder(this.#feeder);
            this.#activeCall = call;

            call.on("ringing", () => {
                try { this.#sock.ev.emit("call.ringing", { callId, to: targetPnJid }); } catch {}
            });
            call.on("connected", () => {
                if (!this.#feeder) {
                    this.#handleAudioCaptureStart();
                }
                if (call.isVideo) {
                    startVideoHeartbeat();
                }
                try { this.#sock.ev.emit("call.connected", { callId, to: targetPnJid, isVideo: call.isVideo }); } catch {}
            });
            call.on("ended", (reason) => {
                try { this.#sock.ev.emit("call.ended", { callId, to: targetPnJid, reason }); } catch {}
            });

            call.on("audio_tx", (pcm) => {
                this.#feeder?.pushChunk(pcm);
            });

            const initQt = [0, 1, 2, 3].includes(Number(opts?.videoQuarterTurn)) ? Number(opts.videoQuarterTurn) : 0;
            const initW = Math.max(16, Math.trunc(Number(opts?.videoWidth) || 320));
            const initH = Math.max(16, Math.trunc(Number(opts?.videoHeight) || 240));
            if (isVideo) {
                this.#signaling?.setDefaultVideoOrientation?.(initQt);
                this.#signaling?.setCallVideoOrientation?.(callId, initQt);
                const isPort = initQt === 1 || initQt === 3 || initW < initH;
                this.#engine?.setScreenSize?.(isPort ? 1080 : 1920, isPort ? 1920 : 1080);
            }

            let videoHeartbeatInterval = null;
            let lastManualVideoTime = 0;
            let hbW = initW;
            let hbH = initH;
            let hbOrient = initQt;
            let blackFrame = createBlackNv12Frame(hbW, hbH);

            const stopVideoHeartbeat = () => {
                if (videoHeartbeatInterval) {
                    clearInterval(videoHeartbeatInterval);
                    videoHeartbeatInterval = null;
                }
            };

            const startVideoHeartbeat = () => {
                if (!call.isVideo || call.isVideoPaused || videoHeartbeatInterval) return;

                videoHeartbeatInterval = setInterval(() => {
                    if (this.#activeCall !== call || !call.isVideo || call.isVideoPaused || (call.state !== CallState.Active && call.state !== CallState.AcceptReceived)) {
                        if (call.state === CallState.Idle || call.state === CallState.Ending || !call.isVideo || call.isVideoPaused) {
                            stopVideoHeartbeat();
                        }
                        return;
                    }
                    if (Date.now() - lastManualVideoTime > 250) {
                        this.#engine?.pushVideoFrame(blackFrame, hbW, hbH, 15, 0, hbOrient);
                    }
                }, 66);
                videoHeartbeatInterval.unref?.();
            };

            call.on("video:state", ({ isVideo: vidOn, localVideoEnabled }) => {
                if (vidOn && localVideoEnabled !== false) {
                    if (call.state === CallState.Active || call.state === CallState.AcceptReceived) {
                        startVideoHeartbeat();
                    }
                } else {
                    stopVideoHeartbeat();
                }
            });

            call.on("video_tx", ({ frameBuffer, width, height, orientation = 0 }) => {
                if ((call.state !== CallState.Active && call.state !== CallState.AcceptReceived) || call.isVideoPaused) return;
                lastManualVideoTime = Date.now();
                hbOrient = orientation;
                if (width > 0 && height > 0 && (width !== hbW || height !== hbH)) {
                    hbW = width;
                    hbH = height;
                    blackFrame = createBlackNv12Frame(hbW, hbH);
                }
                this.#engine?.pushVideoFrame(frameBuffer, width, height, 15, 0, orientation);
                call._emitVideoOut?.({ frameBuffer, width, height, orientation });
            });
            call.on("ended", async () => {
                if (callId) this.#signaling?.unregisterCall?.(callId);
                stopVideoHeartbeat();
                this.#handleAudioCaptureStop(true);
                try { this.#engine?.resetVideoUplink?.(); } catch {}
                try { this.#engine?.endCall(0, false); } catch {}
                await this.#relay?.closeAll?.();
                if (this.#activeCall === call) {
                    this.#activeCall = null;
                }
            });
        }

        const peerDeviceJid = from?.includes(":") ? from : (from?.includes("@") ? from.replace("@", ":0@") : from);
        this.#signaling?.registerInboundCall?.(callId, peerDeviceJid, targetPnJid);
        // Delegate to WASM acceptCall(isMicEnabled, isVideo)
        this.#engine.acceptCall(true, isVideo);
        return call;
    };

    rejectCall = async (callId, from, reason = 0) => {
        await this.init();
        try {
            this.#engine?.rejectCall(callId, typeof reason === "number" ? reason : 0);
        } catch {}
        if (this.#activeCall && (!callId || this.#activeCall.callId.toLowerCase() === String(callId).toLowerCase())) {
            this.#activeCall.end();
            this.#activeCall = null;
        }
    };

    clearActiveCall = async () => {
        const callId = this.#activeCall?.callId;
        if (callId) this.#signaling?.unregisterCall?.(callId);
        this.#handleAudioCaptureStop(true);
        try { this.#engine?.resetVideoUplink?.(); } catch {}
        try { this.#engine?.endCall(0, false); } catch {}
        await this.#relay?.closeAll?.();
        this.#activeCall = null;
    };

    destroy = () => {
        if (this.#destroyed) return;
        this.#destroyed = true;
        if (this.#sock?.ws) {
            if (this.#wsCallHandler) {
                this.#sock.ws.off?.("CB:call", this.#wsCallHandler);
                this.#wsCallHandler = null;
            }
            if (this.#wsReceiptHandler) {
                this.#sock.ws.off?.("CB:receipt", this.#wsReceiptHandler);
                this.#wsReceiptHandler = null;
            }
        }
        if (this.#sock?.ev && this.#evCallHandler) {
            this.#sock.ev.off?.("call", this.#evCallHandler);
            this.#evCallHandler = null;
        }
        this.#handleAudioCaptureStop(true);
        this.#activeCall?._forceEnd("destroy");
        this.#activeCall = null;
        this.#relay?.closeAll();
        this.#engine?.destroy();
        this.#engine = null;
        this.#relay = null;
        this.#signaling = null;
    };

    #handleCallEvent = (eventType, eventData) => {
        this.#log.log("[VoIP-Engine Event] type=" + eventType + ": " + (eventData ? eventData.slice(0, 160) : ""));
        if (eventType === 16 && eventData) {
            try {
                const parsed = JSON.parse(eventData);
                const info = parsed.call_info ?? parsed.callInfo ?? {};
                const callState = Number(info.call_state ?? info.callState ?? 0);
                const stateName = Object.keys(CallState).find(k => CallState[k] === callState) || ("Unknown(" + callState + ")");
                this.#log.log("[VoIP-Engine State] call_state -> " + callState + " (" + stateName + ")");
                const vidInfo = extractCallInfoVideo(info);
                const infoCallId = info.call_id ?? info.callId ?? "";
                if (infoCallId && vidInfo.isVideo) {
                    const normId = String(infoCallId).toLowerCase();
                    const prev = this.#offerVideoByCallId.get(normId);
                    this.#offerVideoByCallId.set(String(infoCallId), true);
                    this.#offerVideoByCallId.set(normId, true);
                    if (!prev && callState === CallState.ReceivedCall) {
                        try {
                            this.#sock.ev.emit("call.updated", { callId: infoCallId, isVideo: true });
                        } catch {}
                    }
                }
                if (this.#activeCall) {
                    if (vidInfo.remoteVideo || vidInfo.upgradeRequested || vidInfo.upgradeCancelled) {
                        this.#activeCall._syncVideoState({
                            remoteVideo: vidInfo.remoteVideo,
                            upgradeRequested: vidInfo.upgradeRequested,
                            upgradeCancelled: vidInfo.upgradeCancelled,
                            source: "wasm_call_info",
                        });
                    }
                    this.#activeCall._updateState(callState);
                }
            } catch {}
        } else if (eventType === 156 && eventData) {
            try {
                this.#log.log("[VoIP-Engine] Relay list update received (event 156)");
                const update = JSON.parse(eventData);
                this.#relay?.updateRelayList(update);
            } catch {}
        } else if (eventType === 2) {
            this.#log.log("[VoIP-Engine] Remote end received (event 2)");
            this.#activeCall?._forceEnd("remote_end");
        } else if (eventData && this.#activeCall && /video|upgrade/i.test(eventData)) {
            try {
                const parsed = JSON.parse(eventData);
                const vidInfo = extractCallInfoVideo(parsed);
                if (vidInfo.upgradeRequested || vidInfo.upgradeCancelled || vidInfo.remoteVideo) {
                    this.#activeCall._syncVideoState({
                        remoteVideo: vidInfo.remoteVideo,
                        upgradeRequested: vidInfo.upgradeRequested,
                        upgradeCancelled: vidInfo.upgradeCancelled,
                        source: `wasm_event_${eventType}`,
                    });
                }
            } catch {}
        }
    };

    #handleAudioCaptureInit = (config) => {
        if (!this.#engine) return;
        this.#captureSampleRate = config.sampleRate || 16000;
        this.#captureChannels = config.channels || 1;
        this.#captureFramesPerChunk = config.framesPerChunk || 320;
        const chunkSamples = this.#captureFramesPerChunk * this.#captureChannels;
        this.#captureChunkBytes = chunkSamples * Float32Array.BYTES_PER_ELEMENT;
        if (!this.#capturePtr) {
            this.#capturePtr = this.#engine.malloc(this.#captureChunkBytes);
        }
    };

    #handleAudioCaptureStart = () => {
        if (!this.#engine) return;
        if (!this.#capturePtr) {
            const chunkSamples = (this.#captureFramesPerChunk || 320) * (this.#captureChannels || 1);
            this.#captureChunkBytes = chunkSamples * Float32Array.BYTES_PER_ELEMENT;
            this.#capturePtr = this.#engine.malloc(this.#captureChunkBytes);
        }
        if (!this.#capturePtr) return;
        const audioSource = this.#activeCall?._audioSource ?? "silence";
        if (this.#feeder) {
            this.#log.log(`[VoIP] AudioFeeder already running, keeping active`);
            return;
        }
        this.#feeder = new AudioFeeder(
            this.#captureSampleRate || 16000,
            this.#captureChannels || 1,
            this.#captureFramesPerChunk || 320,
            (chunk) => {
                this.#activeCall?._emitAudioOut?.(chunk);
                if (this.#engine && this.#capturePtr) {
                    this.#engine.sendAudioData(chunk, this.#capturePtr);
                }
            },
            audioSource
        );
        this.#activeCall?._setFeeder(this.#feeder);
        this.#feeder.start();
        this.#log.log(`[VoIP] AudioFeeder uplink running (source: ${audioSource})`);
    };

    #handleAudioCaptureStop = (force = false) => {
        if (!force && this.#activeCall && this.#activeCall.state !== CallState.Idle && this.#activeCall.state !== CallState.Ending) {
            this.#log.log(`[VoIP] Ignoring stopCaptureJS while call is in progress! (callId: ${this.#activeCall.callId})`);
            return;
        }
        this.#log.log("[VoIP] AudioFeeder stopped");
        this.#feeder?.stop();
        this.#feeder = null;
        // Keep this.#capturePtr allocated across calls for reuse
    };
}
