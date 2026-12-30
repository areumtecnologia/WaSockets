/// <reference types="node" />

import { EventEmitter } from "events";

export interface ScreenMonitorInfo {
    index: number;
    id: string;
    name: string;
    deviceName: string;
    primary: boolean;
    x: number;
    y: number;
    width: number;
    height: number;
    avIndex?: number;
}

export interface VoipRealtimeBridgeOptions {
    recordingsDir?: string | null;
    recordingsUrlPrefix?: string;
    defaultDurationMs?: number;
    autoAnswer?: boolean | ((incomingCall: any) => boolean);
    autoAnswerDelayMs?: number;
    audioWaveformPoints?: number;
    maxHistory?: number;
    onLog?: (entry: { id: string; timestamp: string; type: string; message: string; meta?: any }) => void;
}

export interface VoipRealtimeBridgeStatus {
    connectionState: string;
    me: any | null;
    autoAnswerBot: boolean;
    activeCall: {
        callId: string;
        target: string;
        state: string;
        isVideo: boolean;
        direction: string;
        startTime: number;
        connectedTime: number | null;
        isSharingScreen: boolean;
        activeScreenMonitor: ScreenMonitorInfo | null;
        isRecording: boolean;
    } | null;
    recentCalls: any[];
}

export declare class VoipRealtimeBridge extends EventEmitter {
    io: any;
    options: VoipRealtimeBridgeOptions;
    source: any;
    connectionState: string;
    me: any | null;
    autoAnswerBot: boolean;
    currentCall: any | null;
    activeScreenMonitor: ScreenMonitorInfo | null;
    isSharingScreen: boolean;
    recentCalls: any[];
    destroyed: boolean;

    constructor(source: any, io: any, options?: VoipRealtimeBridgeOptions);
    attachSource(source: any): this;
    dial(target: string, options?: { isVideo?: boolean; durationMs?: number; audioSource?: any; videoOrientation?: string; videoQuarterTurn?: number; videoWidth?: number; videoHeight?: number; [key: string]: any }): Promise<any>;
    acceptCall(callId: string, from: string, options?: { isVideo?: boolean; audioOnly?: boolean; durationMs?: number; audioSource?: any; videoOrientation?: string; videoQuarterTurn?: number; videoWidth?: number; videoHeight?: number; [key: string]: any }): Promise<any>;
    rejectCall(callId: string, from: string, reason?: number | string): Promise<void>;
    hangup(reason?: string): Promise<void>;
    clearActiveCall(): Promise<void>;
    listScreens(forceRefresh?: boolean): Promise<ScreenMonitorInfo[]>;
    bindActiveCall(call: any, meta?: { isVideo?: boolean; target?: string; direction?: string }): void;
    cleanupActiveCall(reason?: string): void;
    getStatus(): VoipRealtimeBridgeStatus;
    getRecentCalls(limit?: number): any[];
    destroy(): void;
}

export declare function createVoipRealtimeBridge(
    source: any,
    io: any,
    options?: VoipRealtimeBridgeOptions
): VoipRealtimeBridge;

export default VoipRealtimeBridge;
