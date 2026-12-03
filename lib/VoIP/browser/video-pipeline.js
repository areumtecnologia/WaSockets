(function (root, factory) {
    if (typeof module === "object" && module.exports) {
        const videoUtils = require("../utils/video");
        const VideoPipeline = factory(videoUtils);
        module.exports = { VideoPipeline, default: VideoPipeline };
    } else {
        const VideoPipeline = factory(root.WaVideoUtils);
        root.WaVideoPipeline = VideoPipeline;
        if (!root.VideoPipeline) {
            root.VideoPipeline = VideoPipeline;
        }
    }
})(typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : this), function (videoUtils) {
    "use strict";

    /**
     * Reusable Browser Video Pipeline for WaSockets VoIP:
     * - Webcam capture -> NV12 (format 0) using shared isomorphic WaVideoUtils
     * - Remote NV12 / I420 / RGBA decoding -> HTML5 Canvas with ImageData caching (low GC)
     * - Real-time FPS counter
     */
    class VideoPipeline {
        constructor(options = {}) {
            this.defaultWidth = options.width || 320;
            this.defaultHeight = options.height || 240;
            this.defaultFps = options.fps || 15;

            this.cameraStream = null;
            this.localVideoElement = null;
            this.remoteCanvas = null;
            this.remoteCtx = null;

            this.offscreenCanvas = null;
            this.offscreenCtx = null;
            this._cachedImageData = null;

            this.txInterval = null;
            this.isCamMuted = false;
            this.fpsCounter = 0;
            this.lastFpsCheck = Date.now();
            this.measuredFps = 0;
        }

        _getUtils() {
            const utils = videoUtils || (typeof globalThis !== "undefined" ? globalThis.WaVideoUtils : null);
            if (!utils) {
                throw new Error("WaVideoUtils must be loaded before VideoPipeline (include /wasockets-voip/video-utils.js).");
            }
            return utils;
        }

        setElements(localVideo, remoteCanvas) {
            this.localVideoElement = localVideo;
            this.remoteCanvas = remoteCanvas;
            if (remoteCanvas) {
                this.remoteCtx = remoteCanvas.getContext("2d");
            }
            this._ensureOffscreen(this.defaultWidth, this.defaultHeight);
        }

        _ensureOffscreen(width, height) {
            if (typeof document === "undefined") return;
            if (!this.offscreenCanvas) {
                this.offscreenCanvas = document.createElement("canvas");
            }
            if (this.offscreenCanvas.width !== width || this.offscreenCanvas.height !== height) {
                this.offscreenCanvas.width = width;
                this.offscreenCanvas.height = height;
                this.offscreenCtx = this.offscreenCanvas.getContext("2d", { willReadFrequently: true });
            }
        }

        async startCamera(onFrameCaptured, fpsOrOptions = 15) {
            this.stopCamera();
            const opts = typeof fpsOrOptions === "object" && fpsOrOptions !== null
                ? fpsOrOptions
                : { fps: fpsOrOptions };
            const utils = this._getUtils();
            const { width, height } = utils.alignMacroblock16(
                opts.width || this.defaultWidth,
                opts.height || this.defaultHeight
            );
            const fps = Math.max(5, Math.min(30, Number(opts.fps) || this.defaultFps));

            this._ensureOffscreen(width, height);

            const stream = await navigator.mediaDevices.getUserMedia({
                video: {
                    width: { ideal: width },
                    height: { ideal: height },
                    frameRate: { ideal: fps },
                },
            });
            this.cameraStream = stream;

            if (this.localVideoElement) {
                this.localVideoElement.srcObject = stream;
                this.localVideoElement.play().catch(() => {});
            }

            const intervalMs = Math.round(1000 / fps);
            this.txInterval = setInterval(() => {
                if (this.isCamMuted || !this.cameraStream || !this.localVideoElement || !this.offscreenCtx) return;
                try {
                    this.offscreenCtx.drawImage(this.localVideoElement, 0, 0, width, height);
                    const imgData = this.offscreenCtx.getImageData(0, 0, width, height);
                    const nv12 = utils.rgbaToNv12(imgData.data, width, height);
                    if (onFrameCaptured) {
                        onFrameCaptured(nv12, width, height);
                    }
                } catch {}
            }, intervalMs);

            return true;
        }

        stopCamera() {
            if (this.txInterval) {
                clearInterval(this.txInterval);
                this.txInterval = null;
            }
            if (this.cameraStream) {
                this.cameraStream.getTracks().forEach((t) => t.stop());
                this.cameraStream = null;
            }
            if (this.localVideoElement) {
                this.localVideoElement.srcObject = null;
            }
        }

        setCameraMuted(muted) {
            this.isCamMuted = Boolean(muted);
            if (this.cameraStream) {
                this.cameraStream.getVideoTracks().forEach((t) => { t.enabled = !this.isCamMuted; });
            }
        }

        rgbaToNv12(rgba, width, height) {
            return this._getUtils().rgbaToNv12(rgba, width, height);
        }

        decodeToRgba(buffer, width, height, format, rgba) {
            return this._getUtils().decodeFrameToRgba(buffer, width, height, format, rgba);
        }

        renderRemoteFrame(frameBuffer, width, height, format = 0) {
            if (!this.remoteCanvas || !this.remoteCtx) return;
            const utils = this._getUtils();

            if (this.remoteCanvas.width !== width || this.remoteCanvas.height !== height) {
                this.remoteCanvas.width = width;
                this.remoteCanvas.height = height;
                this._cachedImageData = null;
            }

            if (!this._cachedImageData || this._cachedImageData.width !== width || this._cachedImageData.height !== height) {
                this._cachedImageData = this.remoteCtx.createImageData(width, height);
            }

            const yuv = frameBuffer instanceof Uint8Array ? frameBuffer : new Uint8Array(frameBuffer);
            utils.decodeFrameToRgba(yuv, width, height, format, this._cachedImageData.data);
            this.remoteCtx.putImageData(this._cachedImageData, 0, 0);

            this.fpsCounter++;
            const now = Date.now();
            if (now - this.lastFpsCheck >= 1000) {
                this.measuredFps = this.fpsCounter;
                this.fpsCounter = 0;
                this.lastFpsCheck = now;
            }
        }
    }

    return VideoPipeline;
});
