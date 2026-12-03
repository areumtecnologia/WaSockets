(function (root, factory) {
    if (typeof module === "object" && module.exports) {
        const api = factory();
        module.exports = api;
        module.exports.default = api;
    } else {
        root.WaVideoUtils = factory();
    }
})(typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : this), function () {
    "use strict";

    /**
     * Pure, zero-dependency, isomorphic video pixel conversion utilities for WaSockets VoIP.
     * Compatible with Node.js (CommonJS/ESM) and browsers (window.WaVideoUtils).
     */

    /**
     * Aligns frame dimensions to 16-pixel macroblock boundaries for crisp VP8/H.264/NV12 encoding.
     * @param {number} width
     * @param {number} height
     * @param {number} [minW=160]
     * @param {number} [minH=128]
     * @returns {{ width: number, height: number }}
     */
    function alignMacroblock16(width, height, minW = 160, minH = 128) {
        const w = Math.max(minW, Math.round((Number(width) || minW) / 16) * 16);
        const h = Math.max(minH, Math.round((Number(height) || minH) / 16) * 16);
        return { width: w, height: h };
    }

    /**
     * Converts RGBA pixels into NV12 (format 0 — Y plane followed by interleaved UV pairs, BT.601).
     * Uses 2x2 chroma averaging for clean color reproduction without chroma aliasing.
     * @param {Uint8Array|Uint8ClampedArray|Buffer} rgba
     * @param {number} width
     * @param {number} height
     * @returns {Uint8Array}
     */
    function rgbaToNv12(rgba, width, height) {
        const ySize = width * height;
        const out = new Uint8Array(Math.floor(ySize * 1.5));
        let uvIndex = ySize;

        for (let y = 0; y < height; y++) {
            const rowOffset = y * width;
            const isEvenRow = (y & 1) === 0;
            const nextRowOffset = Math.min(y + 1, height - 1) * width;
            for (let x = 0; x < width; x++) {
                const p0 = (rowOffset + x) << 2;
                const r = rgba[p0];
                const g = rgba[p0 + 1];
                const b = rgba[p0 + 2];

                out[rowOffset + x] = ((66 * r + 129 * g + 25 * b + 128) >> 8) + 16;

                if (isEvenRow && ((x & 1) === 0)) {
                    const x1 = Math.min(x + 1, width - 1);
                    const p1 = (rowOffset + x1) << 2;
                    const p2 = (nextRowOffset + x) << 2;
                    const p3 = (nextRowOffset + x1) << 2;
                    const avgR = (r + rgba[p1] + rgba[p2] + rgba[p3] + 2) >> 2;
                    const avgG = (g + rgba[p1 + 1] + rgba[p2 + 1] + rgba[p3 + 1] + 2) >> 2;
                    const avgB = (b + rgba[p1 + 2] + rgba[p2 + 2] + rgba[p3 + 2] + 2) >> 2;
                    out[uvIndex++] = ((-38 * avgR - 74 * avgG + 112 * avgB + 128) >> 8) + 128;
                    out[uvIndex++] = ((112 * avgR - 94 * avgG - 18 * avgB + 128) >> 8) + 128;
                }
            }
        }
        return out;
    }

    /**
     * Decodes NV12 (format 0) buffer into RGBA pixels (BT.601).
     * @param {Uint8Array|Buffer} nv12
     * @param {number} width
     * @param {number} height
     * @param {Uint8ClampedArray|Uint8Array} [outRgba] Optional pre-allocated destination buffer
     * @returns {Uint8ClampedArray|Uint8Array}
     */
    function nv12ToRgba(nv12, width, height, outRgba) {
        const size = width * height;
        const rgba = outRgba || new Uint8ClampedArray(size * 4);
        const uvStart = size;
        let yIdx = 0;
        let outIdx = 0;

        for (let j = 0; j < height; j++) {
            const uvRow = (j >> 1) * width;
            for (let i = 0; i < width; i++) {
                const yVal = nv12[yIdx++];
                const uvIdx = uvStart + uvRow + (i & ~1);
                const uVal = nv12[uvIdx];
                const vVal = nv12[uvIdx + 1];

                const c = yVal - 16;
                const d = uVal - 128;
                const e = vVal - 128;

                const r = (298 * c + 409 * e + 128) >> 8;
                const g = (298 * c - 100 * d - 208 * e + 128) >> 8;
                const b = (298 * c + 516 * d + 128) >> 8;

                rgba[outIdx++] = r < 0 ? 0 : (r > 255 ? 255 : r);
                rgba[outIdx++] = g < 0 ? 0 : (g > 255 ? 255 : g);
                rgba[outIdx++] = b < 0 ? 0 : (b > 255 ? 255 : b);
                rgba[outIdx++] = 255;
            }
        }
        return rgba;
    }

    /**
     * Decodes planar I420 (format 1) buffer into RGBA pixels (BT.601).
     * @param {Uint8Array|Buffer} i420
     * @param {number} width
     * @param {number} height
     * @param {Uint8ClampedArray|Uint8Array} [outRgba] Optional pre-allocated destination buffer
     * @returns {Uint8ClampedArray|Uint8Array}
     */
    function i420ToRgba(i420, width, height, outRgba) {
        const size = width * height;
        const rgba = outRgba || new Uint8ClampedArray(size * 4);
        const uOffset = size;
        const vOffset = size + (size >> 2);
        const halfWidth = width >> 1;
        let yIdx = 0;
        let outIdx = 0;

        for (let j = 0; j < height; j++) {
            const uvRow = (j >> 1) * halfWidth;
            for (let i = 0; i < width; i++) {
                const yVal = i420[yIdx++];
                const uvIdx = uvRow + (i >> 1);
                const uVal = i420[uOffset + uvIdx];
                const vVal = i420[vOffset + uvIdx];

                const c = yVal - 16;
                const d = uVal - 128;
                const e = vVal - 128;

                const r = (298 * c + 409 * e + 128) >> 8;
                const g = (298 * c - 100 * d - 208 * e + 128) >> 8;
                const b = (298 * c + 516 * d + 128) >> 8;

                rgba[outIdx++] = r < 0 ? 0 : (r > 255 ? 255 : r);
                rgba[outIdx++] = g < 0 ? 0 : (g > 255 ? 255 : g);
                rgba[outIdx++] = b < 0 ? 0 : (b > 255 ? 255 : b);
                rgba[outIdx++] = 255;
            }
        }
        return rgba;
    }

    /**
     * Decodes any WhatsApp WASM video frame (format 0=NV12, 1=I420, 3=RGBA) into RGBA.
     * @param {Uint8Array|Buffer} buffer
     * @param {number} width
     * @param {number} height
     * @param {number} [format=0]
     * @param {Uint8ClampedArray|Uint8Array} [outRgba]
     * @returns {Uint8ClampedArray|Uint8Array}
     */
    function decodeFrameToRgba(buffer, width, height, format = 0, outRgba) {
        const size = width * height;
        const rgba = outRgba || new Uint8ClampedArray(size * 4);

        if (format === 3 || buffer.length === size * 4) {
            rgba.set(buffer.subarray ? buffer.subarray(0, size * 4) : buffer);
            return rgba;
        }
        if (format === 1) {
            return i420ToRgba(buffer, width, height, rgba);
        }
        return nv12ToRgba(buffer, width, height, rgba);
    }

    /**
     * Generates a valid solid-black NV12 frame (Y=16, UV=128) suitable for video heartbeats.
     * @param {number} [width=320]
     * @param {number} [height=240]
     * @returns {Uint8Array}
     */
    function createBlackNv12Frame(width = 320, height = 240) {
        const ySize = width * height;
        const frame = new Uint8Array(Math.floor(ySize * 1.5));
        frame.fill(16, 0, ySize);
        frame.fill(128, ySize);
        return frame;
    }

    return {
        alignMacroblock16,
        rgbaToNv12,
        nv12ToRgba,
        i420ToRgba,
        decodeFrameToRgba,
        createBlackNv12Frame,
    };
});
