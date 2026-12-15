/**
 * Audio feeder.
 *
 * Spawns ffmpeg to decode `source` into f32le PCM at the requested rate, then
 * meters frames out at chunk-cadence to the WASM uplink.
 *
 * @author ShellTear
 */
import { spawn } from "node:child_process";
const LOW_WATERMARK_CHUNKS = 16;
const MAX_QUEUED_CHUNKS = 1024;
const DEFAULT_WARMUP_MS = 500;

export class AudioFeeder {
    sampleRate;
    channels;
    framesPerChunk;
    onChunk;
    source;
    #proc = null;
    #pending = Buffer.alloc(0);
    #liveSampleBuf = [];
    #queue = [];
    #emitTimer = null;
    #nextEmitAtMs = 0;
    #warmupUntilMs = 0;
    #paused = false;
    #volume = 1.0;
    #isStreamingSpeech = false;
    #silentStreak = 0;

    droppedChunks = 0;
    underflowChunks = 0;
    bytesProduced = 0;
    chunksEmitted = 0;

    constructor(sampleRate, channels, framesPerChunk, onChunk, source = "silence") {
        this.sampleRate = sampleRate;
        this.channels = channels;
        this.framesPerChunk = framesPerChunk;
        this.onChunk = onChunk;
        this.source = source;
    }

    start = () => {
        if (this.#proc || this.#emitTimer)
            return;
        const chunkSamples = this.framesPerChunk * this.channels;
        const chunkBytes = chunkSamples * Float32Array.BYTES_PER_ELEMENT;
        const chunkIntervalMs = (this.framesPerChunk / this.sampleRate) * 1000;
        
        if (!this.source || this.source === "silence" || this.source === "live") {
            const silentChunk = new Float32Array(chunkSamples);
            for (let i = 0; i < chunkSamples; i++) { silentChunk[i] = (Math.random() - 0.5) * 1e-4; }

            // Drift-free monotonic pacer: on Windows setInterval(20) ticks at ~31.25ms (32Hz instead of 50Hz),
            // which caused 36% packet underrun + queue overflow drops! A 10ms tick with monotonic catch-up
            // delivers an exact 50.00 chunks/sec (16,000 samples/sec) average rate to WhatsApp WASM Opus.
            const PREBUFFER_CHUNKS = 3; // 60ms jitter buffer before starting playback
            const FADE_SAMPLES = Math.min(48, Math.floor(chunkSamples / 4)); // 3ms anti-click ramp
            this.#nextEmitAtMs = Date.now();
            this.#isStreamingSpeech = false;
            this.#silentStreak = 0;

            this.#emitTimer = setInterval(() => {
                const now = Date.now();
                if (now - this.#nextEmitAtMs > 200) {
                    this.#nextEmitAtMs = now;
                }
                let emitted = 0;
                while (this.#nextEmitAtMs <= now && emitted < 4) {
                    this.#nextEmitAtMs += chunkIntervalMs;
                    emitted++;
                    this.chunksEmitted += 1;

                    let nextChunk = null;
                    if (!this.#paused) {
                        if (!this.#isStreamingSpeech) {
                            if (this.#queue.length >= PREBUFFER_CHUNKS) {
                                this.#isStreamingSpeech = true;
                                this.#silentStreak = 0;
                                nextChunk = this.#queue.shift();
                                // Smooth 3ms fade-in to prevent click at start of utterance
                                if (nextChunk) {
                                    const copy = new Float32Array(nextChunk);
                                    for (let i = 0; i < FADE_SAMPLES; i++) {
                                        copy[i] *= i / FADE_SAMPLES;
                                    }
                                    nextChunk = copy;
                                }
                            }
                        } else if (this.#queue.length > 0) {
                            this.#silentStreak = 0;
                            nextChunk = this.#queue.shift();
                        } else {
                            this.underflowChunks += 1;
                            this.#silentStreak += 1;
                            // After 100ms of empty queue, re-arm pre-buffer for the next utterance
                            if (this.#silentStreak >= 5) {
                                this.#isStreamingSpeech = false;
                            }
                        }
                    }

                    this.onChunk(this.#applyVolume(nextChunk || silentChunk));
                }
            }, 10);
            return;
        }

        this.#spawnFfmpeg(chunkSamples, chunkBytes, chunkIntervalMs);
    };

    stop = () => {
        if (this.#emitTimer) {
            clearInterval(this.#emitTimer);
            clearTimeout(this.#emitTimer);
            this.#emitTimer = null;
        }
        this.#proc?.kill("SIGTERM");
        this.#proc = null;
        this.#pending = Buffer.alloc(0);
        this.#queue = [];
        this.#warmupUntilMs = 0;
    };

    pause = () => {
        this.#paused = true;
    };

    resume = () => {
        this.#paused = false;
    };

    setVolume = (gain) => {
        this.#volume = Math.max(0, Number(gain) || 1.0);
    };

    clearQueue = () => {
        this.#queue = [];
        this.#liveSampleBuf.length = 0;
        this.#pending = Buffer.alloc(0);
        this.#isStreamingSpeech = false;
        this.#silentStreak = 0;
    };

    pushChunk = (chunk) => {
        if (!chunk || !chunk.length) return;
        const chunkSamples = this.framesPerChunk * this.channels;
        const MAX_LIVE_QUEUE = 500; // 10s headroom so bursts never silently drop frames

        // Fast path: exact chunk size and no leftover samples
        if (chunk.length === chunkSamples && this.#liveSampleBuf.length === 0) {
            if (this.#queue.length < MAX_LIVE_QUEUE) {
                this.#queue.push(chunk);
            } else {
                this.droppedChunks += 1;
            }
            return;
        }

        // Re-chunk arbitrary incoming buffer lengths into exact chunkSamples frames
        for (let i = 0; i < chunk.length; i++) {
            this.#liveSampleBuf.push(chunk[i]);
        }
        while (this.#liveSampleBuf.length >= chunkSamples) {
            const frame = new Float32Array(this.#liveSampleBuf.splice(0, chunkSamples));
            if (this.#queue.length < MAX_LIVE_QUEUE) {
                this.#queue.push(frame);
            } else {
                this.droppedChunks += 1;
            }
        }
    };

    playFile = (filePath) => {
        if (this.#proc) {
            this.#proc.kill("SIGTERM");
            this.#proc = null;
        }
        this.clearQueue();
        this.source = filePath;

        const chunkSamples = this.framesPerChunk * this.channels;
        const chunkBytes = chunkSamples * Float32Array.BYTES_PER_ELEMENT;
        const chunkIntervalMs = (this.framesPerChunk / this.sampleRate) * 1000;

        // If interval is already active, spawn ffmpeg to feed into #queue
        if (this.#emitTimer) {
            const inputArgs = this.#resolveInputArgs();
            this.#proc = spawn("ffmpeg", [
                "-hide_banner",
                "-loglevel", "error",
                "-thread_queue_size", "512",
                ...inputArgs,
                "-f", "f32le",
                "-ac", String(this.channels),
                "-ar", String(this.sampleRate),
                "pipe:1",
            ]);
            this.#setupProcHandlers(chunkSamples, chunkBytes);
        } else {
            this.#spawnFfmpeg(chunkSamples, chunkBytes, chunkIntervalMs);
        }
    };

    getStats = () => ({
        droppedChunks: this.droppedChunks,
        underflowChunks: this.underflowChunks,
        bytesProduced: this.bytesProduced,
        chunksEmitted: this.chunksEmitted,
        queueLength: this.#queue.length,
        isPaused: this.#paused,
        volume: this.#volume
    });

    #applyVolume = (chunk) => {
        if (this.#volume === 1.0 || !chunk) return chunk;
        const out = new Float32Array(chunk.length);
        for (let i = 0; i < chunk.length; i++) {
            out[i] = Math.max(-1, Math.min(1, chunk[i] * this.#volume));
        }
        return out;
    };

    #spawnFfmpeg = (chunkSamples, chunkBytes, chunkIntervalMs) => {
        const inputArgs = this.#resolveInputArgs();
        this.#proc = spawn("ffmpeg", [
            "-hide_banner",
            "-loglevel", "error",
            "-thread_queue_size", "512",
            ...inputArgs,
            "-f", "f32le",
            "-ac", String(this.channels),
            "-ar", String(this.sampleRate),
            "pipe:1",
        ]);
        this.#setupProcHandlers(chunkSamples, chunkBytes);
        this.#nextEmitAtMs = 0;
        this.#warmupUntilMs = Date.now() + DEFAULT_WARMUP_MS;
        this.#scheduleNext(chunkSamples, chunkIntervalMs);
    };

    #setupProcHandlers = (chunkSamples, chunkBytes) => {
        this.#proc.stdout.on("data", (chunk) => {
            this.#pending = Buffer.concat([this.#pending, chunk]);
            while (this.#pending.length >= chunkBytes) {
                if (this.#queue.length >= MAX_QUEUED_CHUNKS) {
                    this.#proc?.stdout.pause();
                    break;
                }
                const frame = this.#pending.subarray(0, chunkBytes);
                this.#pending = this.#pending.subarray(chunkBytes);
                const out = new Float32Array(chunkSamples);
                out.set(new Float32Array(frame.buffer, frame.byteOffset, chunkSamples));
                this.bytesProduced += chunkBytes;
                this.#queue.push(out);
            }
        });
        this.#proc.stderr.on("data", (chunk) => {
            process.stderr.write(`[AudioFeeder] ${chunk.toString().trim()}\n`);
        });
        this.#proc.on("exit", (code) => {
            if (code !== 0 && code !== null) {
                process.stderr.write(`[AudioFeeder] ffmpeg exited with code=${code}\n`);
            }
            this.#proc = null;
        });
    };

    #resolveInputArgs = () => {
        if (!this.source || this.source === "silence") {
            return ["-f", "lavfi", "-i", `aevalsrc=0:d=3600:s=${this.sampleRate}`];
        }
        if (this.source.startsWith("lavfi:")) {
            return ["-f", "lavfi", "-i", this.source.slice("lavfi:".length)];
        }
        return ["-i", this.source];
    };

    #scheduleNext = (chunkSamples, chunkIntervalMs) => {
        if (!this.#proc && this.#queue.length === 0) {
            // Keep timer running with silence keepalives if proc exited
            this.#emitTimer = setTimeout(() => {
                this.#flushOne(chunkSamples);
                this.#scheduleNext(chunkSamples, chunkIntervalMs);
            }, chunkIntervalMs);
            return;
        }
        const now = Date.now();
        if (this.#nextEmitAtMs === 0)
            this.#nextEmitAtMs = now;
        const delayMs = Math.max(0, this.#nextEmitAtMs - now);
        this.#emitTimer = setTimeout(() => {
            this.#emitTimer = null;
            if (this.#queue.length < LOW_WATERMARK_CHUNKS && Date.now() < this.#warmupUntilMs) {
                this.#nextEmitAtMs = Date.now() + 10;
                this.#scheduleNext(chunkSamples, chunkIntervalMs);
                return;
            }
            this.#flushOne(chunkSamples);
            this.#nextEmitAtMs += chunkIntervalMs;
            this.#scheduleNext(chunkSamples, chunkIntervalMs);
        }, delayMs);
    };

    #flushOne = (chunkSamples) => {
        let nextChunk = !this.#paused ? this.#queue.shift() : null;
        if (!nextChunk) {
            nextChunk = new Float32Array(chunkSamples);
            for (let i = 0; i < chunkSamples; i++) { nextChunk[i] = (Math.random() - 0.5) * 1e-4; }
            this.underflowChunks += 1;
        }
        this.chunksEmitted += 1;
        this.onChunk(this.#applyVolume(nextChunk));
        if (this.#proc?.stdout.isPaused() && this.#queue.length <= MAX_QUEUED_CHUNKS / 4) {
            this.#proc.stdout.resume();
        }
    };
}
