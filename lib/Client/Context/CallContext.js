"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { EventEmitter } = require("events")
const { JidNormalizer } = require("../Normalizers/JidNormalizer")

class CallContext extends EventEmitter {
    /**
     * @param {import('../WaClient').WaClient} client
     * @param {Object} callData - Inbound call offer or active call metadata
     * @param {Object} [activeCallInstance] - Low-level WebAssembly ActiveCall instance
     */
    constructor(client, callData, activeCallInstance = null) {
        super()
        this.client = client
        this.raw = callData || {}

        this.id = this.raw.id || this.raw.callId || ''
        this.callId = this.id
        this.from = this.raw.from || this.raw.chatId || ''
        this.fromNumber = JidNormalizer.toPhoneNumber(this.from)
        this.isVideo = Boolean(this.raw.isVideo)
        this.direction = this.raw.direction || (activeCallInstance?.direction) || 'inbound'
        this.status = this.raw.status || 'calling'
        this.startTime = this.raw.date ? new Date(this.raw.date).getTime() : (activeCallInstance?.startTime || Date.now())
        this.connectedTime = activeCallInstance?.connectedTime || null
        this.rawNode = this.raw.rawNode || null
        this.instance = activeCallInstance || null

        if (this.instance) {
            this._bindInstanceEvents(this.instance)
        }
    }

    _bindInstanceEvents(instance) {
        if (!instance || typeof instance.on !== 'function') return
        instance.on("audio", (audioData) => this.emit("audio", audioData))
        instance.on("audio_out", (audioData) => this.emit("audio_out", audioData))
        instance.on("video", (videoData) => this.emit("video", videoData))
        instance.on("video_out", (videoData) => this.emit("video_out", videoData))
        instance.on("speaking", (vad) => this.emit("speaking", vad))
        instance.on("silence", (vad) => this.emit("silence", vad))
        instance.on("stats", (stats) => this.emit("stats", stats))
        instance.on("telemetry", (telemetry) => this.emit("telemetry", telemetry))
        instance.on("video:state", (state) => {
            if (state && typeof state.isVideo === 'boolean') {
                this.isVideo = state.isVideo
            }
            this.emit("video:state", state)
        })
        instance.on("video:upgraded", (state) => {
            this.isVideo = true
            this.emit("video:upgraded", state)
        })
        instance.on("video:downgraded", (state) => {
            this.isVideo = false
            this.emit("video:downgraded", state)
        })
        instance.on("video:upgrade_request", (info) => this.emit("video:upgrade_request", info))
        instance.on("video:upgrade_cancelled", (info) => this.emit("video:upgrade_cancelled", info))
        instance.on("video:upgrade_rejected", (info) => this.emit("video:upgrade_rejected", info))
        instance.on("screenshare:started", (info) => {
            this.isVideo = true
            this.emit("screenshare:started", info)
        })
        instance.on("screenshare:switched", (info) => this.emit("screenshare:switched", info))
        instance.on("screenshare:stopped", (code) => this.emit("screenshare:stopped", code))
        instance.on("screenshare:error", (err) => this.emit("screenshare:error", err))
        instance.on("ringing", () => {
            this.status = 'ringing'
            this.emit("ringing")
        })
        instance.on("connected", (data) => {
            this.status = 'connected'
            this.connectedTime = instance.connectedTime || Date.now()
            this.emit("connected", data)
            this.emit("accepted", data)
        })
        instance.on("state", (stateData) => {
            const st = typeof stateData === 'object' ? (stateData?.to || stateData?.state) : stateData
            this.status = String(st)
            this.emit("state", stateData)
            if (st === 'accepted' || st === 'connected' || st === 5 || st === 6) {
                if (!this.connectedTime) this.connectedTime = instance.connectedTime || Date.now()
                this.emit("accepted", stateData)
                this.emit("connected", stateData)
            }
        })
        instance.on("ended", (endData, summary) => {
            this.status = 'ended'
            this.emit("ended", endData, summary)
        })
    }

    _getSock() {
        if (!this.client.sock) {
            throw new Error('Socket is not connected.')
        }
        return this.client.sock
    }

    /**
     * Atende a chamada recebida via WebAssembly VoIP
     * @param {Object} [options={}]
     */
    async accept(options = {}) {
        const sock = this._getSock()
        if (!sock.acceptCall) {
            throw new Error('VoIP stack is not initialized on the underlying socket.')
        }

        const callOptions = {
            isVideo: options.audioOnly === true ? false : (options.isVideo !== undefined ? Boolean(options.isVideo) : this.isVideo),
            audioOnly: Boolean(options.audioOnly),
            rawNode: this.raw?.rawNode || this.rawNode,
            ...options
        }

        const activeCall = await sock.acceptCall(this.id, this.from, callOptions)
        this.instance = activeCall
        this.isVideo = Boolean(activeCall?.isVideo ?? callOptions.isVideo)
        this._bindInstanceEvents(activeCall)
        this.status = 'connected'
        return activeCall
    }

    /**
     * Rejeita a chamada recebida
     * @param {number|string} [reason=0]
     */
    async reject(reason = 0) {
        const sock = this._getSock()
        if (sock.rejectCall) {
            await sock.rejectCall(this.id, this.from, reason)
        }
        this.status = 'rejected'
    }

    get isConnected() {
        const state = this.instance?.state
        return this.status === 'connected' || this.status === 'accepted' || state === 5 || state === 6 || state === 'connected' || state === 'accepted'
    }

    get isEnded() {
        const state = this.instance?.state
        return this.status === 'ended' || this.status === 'rejected' || Boolean(this.instance?.ended) || state === 0 || state === 13
    }

    /**
     * Encerra a chamada em andamento
     */
    async hangup() {
        if (this.isEnded) return
        if (this.instance && typeof this.instance.end === 'function') {
            await this.instance.end()
        } else if (this.instance && typeof this.instance.terminate === 'function') {
            await this.instance.terminate()
        } else {
            const sock = this._getSock()
            if (sock.rejectCall) {
                await sock.rejectCall(this.id, this.from, 0)
            }
        }
        this.status = 'ended'
    }

    /**
     * Transmite áudio na chamada conectada
     * @param {string|Buffer} audioPathOrBuffer
     */
    async playAudio(audioPathOrBuffer) {
        if (this.instance && typeof this.instance.playAudio === 'function') {
            return this.instance.playAudio(audioPathOrBuffer)
        }
        if (this.instance && typeof this.instance.pushAudio === 'function') {
            const fs = require('fs')
            const buf = typeof audioPathOrBuffer === 'string' ? fs.readFileSync(audioPathOrBuffer) : audioPathOrBuffer
            return this.instance.pushAudio(buf)
        }
        throw new Error('No active audio stream or call is not connected yet.')
    }

        pushAudio(audioData, options = {}) {
        return this.instance?.pushAudio?.(audioData, options)
    }

    clearAudioQueue() {
        return this.instance?.clearAudioQueue?.()
    }

    pushVideo(frameBuffer, width, height, orientation = 0) {
        return this.instance?.pushVideo?.(frameBuffer, width, height, orientation)
    }

    pushVideoRgba(rgbaBuffer, width, height) {
        return this.instance?.pushVideoRgba?.(rgbaBuffer, width, height)
    }

    mute(muted) {
        return this.instance?.mute?.(Boolean(muted))
    }

    enableVideo() {
        const res = this.instance?.enableVideo?.()
        if (res) this.isVideo = true
        return res
    }

    upgradeToVideo() {
        return this.enableVideo()
    }

    disableVideo() {
        const res = this.instance?.disableVideo?.()
        if (res) this.isVideo = false
        return res
    }

    downgradeToAudio() {
        return this.disableVideo()
    }

    toggleVideo(enabled) {
        const res = this.instance?.toggleVideo?.(enabled)
        if (res && typeof res.isVideo === 'boolean') this.isVideo = res.isVideo
        return res
    }

    acceptVideoUpgrade(peerJid) {
        const res = this.instance?.acceptVideoUpgrade?.(peerJid)
        if (res) this.isVideo = true
        return res
    }

    rejectVideoUpgrade() {
        const res = this.instance?.rejectVideoUpgrade?.()
        if (res) this.isVideo = false
        return res
    }

    pauseVideo() {
        return this.instance?.pauseVideo?.()
    }

    resumeVideo() {
        return this.instance?.resumeVideo?.()
    }

    get isLocalVideoEnabled() {
        return Boolean(this.instance?.isLocalVideoEnabled ?? this.isVideo)
    }

    get isRemoteVideoEnabled() {
        return Boolean(this.instance?.isRemoteVideoEnabled ?? this.isVideo)
    }

    get isSharingScreen() {
        return Boolean(this.instance?.isSharingScreen)
    }

    get activeScreenMonitor() {
        return this.instance?.activeScreenMonitor || null
    }

    startScreenShare(options = {}) {
        return this.instance?.startScreenShare?.(options)
    }

    switchScreenMonitor(monitorOrIndex, options = {}) {
        return this.instance?.switchScreenMonitor?.(monitorOrIndex, options)
    }

    stopScreenShare() {
        return this.instance?.stopScreenShare?.()
    }

    get isRecording() {
        return Boolean(this.instance?.isRecording)
    }

    get recordingPath() {
        return this.instance?.recordingPath || null
    }

    recordToFile(filePath, options = {}) {
        return this.instance?.recordToFile?.(filePath, options)
    }

    stopRecording() {
        return this.instance?.stopRecording?.()
    }

    getStats() {
        return this.instance?.getStats?.()
    }

    getSummary(reason) {
        return this.instance?.getSummary?.(reason) || {
            callId: this.id,
            direction: this.direction,
            target: this.fromNumber || this.from,
            isVideo: this.isVideo,
            reason: reason || this.status,
            startTime: this.startTime,
            connectedTime: this.connectedTime
        }
    }

    getTelemetry() {
        return this.instance?.getTelemetry?.() || null
    }

    async end() {
        return this.hangup()
    }

    toString() {
        return `[Call ${this.id}] ${this.fromNumber} (${this.isVideo ? 'Vídeo' : 'Voz'}) - status: ${this.status}`
    }

    toJSON() {
        return {
            id: this.id,
            callId: this.id,
            from: this.from,
            fromNumber: this.fromNumber,
            target: this.fromNumber || this.from,
            direction: this.direction,
            isVideo: this.isVideo,
            status: this.status,
            startTime: this.startTime,
            connectedTime: this.connectedTime,
            isSharingScreen: this.isSharingScreen,
            activeScreenMonitor: this.activeScreenMonitor,
            isRecording: this.isRecording,
            recordingPath: this.recordingPath
        }
    }

    [Symbol.toPrimitive]() {
        return this.toString()
    }
}

exports.CallContext = CallContext
exports.default = CallContext
