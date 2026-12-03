/// <reference types="node" />

export interface FrameDimensions {
    width: number;
    height: number;
}

export declare function alignMacroblock16(
    width: number,
    height: number,
    minW?: number,
    minH?: number
): FrameDimensions;

export declare function rgbaToNv12(
    rgba: Uint8Array | Uint8ClampedArray | Buffer,
    width: number,
    height: number
): Uint8Array;

export declare function nv12ToRgba(
    nv12: Uint8Array | Buffer,
    width: number,
    height: number,
    outRgba?: Uint8ClampedArray | Uint8Array
): Uint8ClampedArray | Uint8Array;

export declare function i420ToRgba(
    i420: Uint8Array | Buffer,
    width: number,
    height: number,
    outRgba?: Uint8ClampedArray | Uint8Array
): Uint8ClampedArray | Uint8Array;

export declare function decodeFrameToRgba(
    buffer: Uint8Array | Buffer,
    width: number,
    height: number,
    format?: number,
    outRgba?: Uint8ClampedArray | Uint8Array
): Uint8ClampedArray | Uint8Array;

export declare function createBlackNv12Frame(width?: number, height?: number): Uint8Array;
