(function (root, factory) {
    if (typeof module === "object" && module.exports) {
        const AudioPipeline = factory();
        module.exports = { AudioPipeline, default: AudioPipeline };
    } else {
        const AudioPipeline = factory();
        root.WaAudioPipeline = AudioPipeline;
        if (!root.AudioPipeline) {
            root.AudioPipeline = AudioPipeline;
        }
    }
})(typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : this), function () {
    "use strict";

    /**
     * Reusable Browser Audio Pipeline for WaSockets VoIP:
     * - 16kHz / 320-sample (20ms) microphone uplink streaming
     * - Jitter-buffered Web Audio downlink playback
     * - Dual-tone incoming call ringtone synthesizer
     * - HTML5 Canvas waveform visualizer
     */
    class AudioPipeline {
        constructor(options = {}) {
            this.options = {
                targetSampleRate: options.targetSampleRate || 16000,
                chunkSamples: options.chunkSamples || 320,
                maxBufferSeconds: options.maxBufferSeconds || 0.3,
                ...options,
            };
            this.audioCtx = null;
            this.micStream = null;
            this.micSource = null;
            this.micProcessor = null;
            this.micGain = null;

            this.speakerProcessor = null;
            this.speakerQueue = [];
            this.outputGain = null;
            this.volumeLevel = 1.0;

            this.ringtoneInterval = null;
            this.visualizerCanvas = null;
            this.visualizerCtx = null;
        }

        getAudioContext() {
            if (!this.audioCtx) {
                const g = typeof globalThis !== "undefined" ? globalThis : window;
                const AudioCtxClass = g.AudioContext || g.webkitAudioContext;
                if (!AudioCtxClass) {
                    throw new Error("Web Audio API (AudioContext) is not available in this environment.");
                }
                this.audioCtx = new AudioCtxClass({ latencyHint: "interactive" });
            }
            if (this.audioCtx.state === "suspended") {
                this.audioCtx.resume().catch(() => {});
            }
            return this.audioCtx;
        }

        async startMicrophone(onAudioChunk) {
            if (this.micProcessor || this.micStream) return;
            const ctx = this.getAudioContext();
            const stream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    echoCancellation: true,
                    noiseSuppression: true,
                    autoGainControl: true,
                    channelCount: 1,
                },
            });
            this.micStream = stream;
            this.micSource = ctx.createMediaStreamSource(stream);

            const processor = ctx.createScriptProcessor(1024, 1, 1);
            this.micProcessor = processor;

            const chunkSamples = this.options.chunkSamples;
            let micBuffer = [];
            processor.onaudioprocess = (e) => {
                const inputData = e.inputBuffer.getChannelData(0);
                const resampled = this.resampleTo16k(inputData, ctx.sampleRate);

                for (let i = 0; i < resampled.length; i++) {
                    micBuffer.push(resampled[i]);
                }

                while (micBuffer.length >= chunkSamples) {
                    const chunk = micBuffer.slice(0, chunkSamples);
                    micBuffer = micBuffer.slice(chunkSamples);
                    if (onAudioChunk) {
                        onAudioChunk(chunk);
                    }
                }
            };

            this.micGain = ctx.createGain();
            this.micGain.gain.value = 0;

            this.micSource.connect(processor);
            processor.connect(this.micGain);
            this.micGain.connect(ctx.destination);
        }

        stopMicrophone() {
            if (this.micStream) {
                this.micStream.getTracks().forEach((t) => t.stop());
                this.micStream = null;
            }
            if (this.micSource) {
                try { this.micSource.disconnect(); } catch {}
                this.micSource = null;
            }
            if (this.micProcessor) {
                try { this.micProcessor.disconnect(); } catch {}
                this.micProcessor = null;
            }
            if (this.micGain) {
                try { this.micGain.disconnect(); } catch {}
                this.micGain = null;
            }
        }

        setMicMuted(muted) {
            if (this.micStream) {
                this.micStream.getAudioTracks().forEach((t) => { t.enabled = !muted; });
            }
        }

        resampleTo16k(inputData, fromSampleRate) {
            const targetRate = this.options.targetSampleRate;
            if (fromSampleRate === targetRate) {
                return inputData;
            }
            const ratio = fromSampleRate / targetRate;
            const newLength = Math.round(inputData.length / ratio);
            const result = new Float32Array(newLength);
            for (let i = 0; i < newLength; i++) {
                const srcPos = i * ratio;
                const idx = Math.floor(srcPos);
                const frac = srcPos - idx;
                const s0 = inputData[idx] || 0;
                const s1 = inputData[idx + 1] !== undefined ? inputData[idx + 1] : s0;
                result[i] = s0 + frac * (s1 - s0);
            }
            return result;
        }

        initSpeaker() {
            if (this.speakerProcessor) return;
            const ctx = this.getAudioContext();

            this.outputGain = ctx.createGain();
            this.outputGain.gain.value = this.volumeLevel;

            this.speakerProcessor = ctx.createScriptProcessor(1024, 0, 1);
            this.speakerProcessor.onaudioprocess = (e) => {
                const outputBuffer = e.outputBuffer.getChannelData(0);
                if (this.speakerQueue.length >= outputBuffer.length) {
                    const chunk = this.speakerQueue.splice(0, outputBuffer.length);
                    outputBuffer.set(chunk);
                } else if (this.speakerQueue.length > 0) {
                    const available = this.speakerQueue.length;
                    const chunk = this.speakerQueue.splice(0, available);
                    outputBuffer.set(chunk);
                    outputBuffer.fill(0, available);
                } else {
                    outputBuffer.fill(0);
                }
            };

            this.speakerProcessor.connect(this.outputGain);
            this.outputGain.connect(ctx.destination);
        }

        queueRemoteAudio(pcm16kArray) {
            this.initSpeaker();
            const ctx = this.getAudioContext();
            const targetRate = this.options.targetSampleRate;
            const ratio = ctx.sampleRate / targetRate;
            const outLen = Math.round(pcm16kArray.length * ratio);
            const upsampled = new Float32Array(outLen);

            for (let i = 0; i < outLen; i++) {
                const srcPos = i / ratio;
                const idx = Math.floor(srcPos);
                const frac = srcPos - idx;
                const s0 = pcm16kArray[idx] || 0;
                const s1 = pcm16kArray[idx + 1] !== undefined ? pcm16kArray[idx + 1] : s0;
                upsampled[i] = s0 + frac * (s1 - s0);
            }

            for (let i = 0; i < upsampled.length; i++) {
                this.speakerQueue.push(upsampled[i]);
            }

            const maxBufferSamples = Math.floor(ctx.sampleRate * this.options.maxBufferSeconds);
            if (this.speakerQueue.length > maxBufferSamples) {
                this.speakerQueue = this.speakerQueue.slice(this.speakerQueue.length - maxBufferSamples);
            }
        }

        setSpeakerVolume(volume) {
            this.volumeLevel = Math.max(0, Math.min(2.0, Number(volume) || 0));
            if (this.outputGain) {
                this.outputGain.gain.value = this.volumeLevel;
            }
        }

        stopSpeaker() {
            if (this.speakerProcessor) {
                try { this.speakerProcessor.disconnect(); } catch {}
                this.speakerProcessor = null;
            }
            if (this.outputGain) {
                try { this.outputGain.disconnect(); } catch {}
                this.outputGain = null;
            }
            this.speakerQueue = [];
        }

        startRingtone() {
            this.stopRingtone();
            const ctx = this.getAudioContext();
            const playTone = () => {
                try {
                    const now = ctx.currentTime;
                    const osc1 = ctx.createOscillator();
                    const osc2 = ctx.createOscillator();
                    const gain = ctx.createGain();

                    osc1.type = "sine";
                    osc1.frequency.setValueAtTime(440, now);
                    osc2.type = "triangle";
                    osc2.frequency.setValueAtTime(480, now);

                    gain.gain.setValueAtTime(0, now);
                    gain.gain.linearRampToValueAtTime(0.2, now + 0.1);
                    gain.gain.exponentialRampToValueAtTime(0.001, now + 1.2);

                    osc1.connect(gain);
                    osc2.connect(gain);
                    gain.connect(ctx.destination);

                    osc1.start(now);
                    osc2.start(now);
                    osc1.stop(now + 1.2);
                    osc2.stop(now + 1.2);
                } catch {}
            };

            playTone();
            this.ringtoneInterval = setInterval(playTone, 2400);
        }

        stopRingtone() {
            if (this.ringtoneInterval) {
                clearInterval(this.ringtoneInterval);
                this.ringtoneInterval = null;
            }
        }

        attachVisualizer(canvasElement) {
            this.visualizerCanvas = canvasElement;
            this.visualizerCtx = canvasElement ? canvasElement.getContext("2d") : null;
        }

        renderWaveform(samplePoints, volumeDb, isSpeaking = false) {
            if (!this.visualizerCanvas || !this.visualizerCtx) return;
            const canvas = this.visualizerCanvas;
            const ctx = this.visualizerCtx;
            const width = canvas.width;
            const height = canvas.height;

            ctx.clearRect(0, 0, width, height);

            const midY = height / 2;
            ctx.beginPath();
            ctx.strokeStyle = isSpeaking ? "rgba(37, 211, 102, 0.2)" : "rgba(255, 255, 255, 0.08)";
            ctx.lineWidth = 1;
            ctx.moveTo(0, midY);
            ctx.lineTo(width, midY);
            ctx.stroke();

            if (!samplePoints || samplePoints.length === 0) return;

            ctx.beginPath();
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = isSpeaking ? "#25D366" : "#00A884";
            ctx.shadowColor = isSpeaking ? "rgba(37, 211, 102, 0.6)" : "transparent";
            ctx.shadowBlur = isSpeaking ? 12 : 0;

            const sliceWidth = width / Math.max(1, samplePoints.length - 1);
            let x = 0;

            for (let i = 0; i < samplePoints.length; i++) {
                const v = samplePoints[i] * 1.8;
                const y = midY + v * (height / 2.2);
                if (i === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
                x += sliceWidth;
            }
            ctx.stroke();
        }
    }

    return AudioPipeline;
});
