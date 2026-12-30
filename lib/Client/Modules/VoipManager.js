"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { JidNormalizer } = require("../Normalizers/JidNormalizer")
const { CallContext } = require("../Context/CallContext")

class VoipManager {
    /**
     * @param {import('../WaClient').WaClient} client
     */
    constructor(client) {
        this.client = client
        this._activeCallCache = new WeakMap()
        this._activeCallCtx = null
    }

    _getSock() {
        if (!this.client.sock) {
            throw new Error('Socket is not connected.')
        }
        return this.client.sock
    }

    _registerCallContext(rawInstance, ctx) {
        if (rawInstance && typeof rawInstance === 'object' && ctx) {
            this._activeCallCache.set(rawInstance, ctx)
            this._activeCallCtx = ctx
            if (typeof ctx.once === 'function') {
                ctx.once('ended', () => {
                    if (this._activeCallCtx === ctx) {
                        this._activeCallCtx = null
                    }
                })
            }
        }
        return ctx
    }

    _wrapActiveCall(activeCall, meta = {}) {
        const rawInstance = activeCall?.instance || activeCall
        if (rawInstance && typeof rawInstance === 'object' && this._activeCallCache.has(rawInstance)) {
            return this._activeCallCache.get(rawInstance)
        }
        const ctx = new CallContext(this.client, {
            id: meta.id || activeCall?.callId || activeCall?.id || '',
            from: meta.from || activeCall?.peer?.pnJid || activeCall?.peer?.phoneNumber || activeCall?.target || '',
            direction: meta.direction || activeCall?.direction || 'outbound',
            isVideo: Boolean(meta.isVideo ?? activeCall?.isVideo),
            status: meta.status || (typeof activeCall?.state === 'string' ? activeCall.state : 'active'),
            date: meta.date || activeCall?.startTime
        }, rawInstance)
        return this._registerCallContext(rawInstance, ctx)
    }

    /**
     * Realiza uma chamada de voz ou vídeo WhatsApp via WebAssembly
     * @param {string} phoneNumber - Telefone ou JID de destino
     * @param {Object} [options={}]
     * @returns {Promise<CallContext>}
     */
    async call(phoneNumber, options = {}) {
        const sock = this._getSock()
        if (!sock.call) {
            throw new Error('VoIP engine is not enabled in this WaSockets build.')
        }
        const cleanNumber = JidNormalizer.toPhoneNumber(phoneNumber) || phoneNumber
        const isVideo = Boolean(options.isVideo)
        if (this.activeCall) { this.clearActiveCall() }
        const activeCall = await sock.call(cleanNumber, { ...options, isVideo })
        return this._wrapActiveCall(activeCall, {
            id: activeCall.callId,
            from: cleanNumber,
            direction: 'outbound',
            isVideo: Boolean(activeCall?.isVideo ?? isVideo),
            status: 'calling'
        })
    }

    /**
     * Realiza uma chamada de vídeo WhatsApp
     * @param {string} phoneNumber
     * @param {Object} [options={}]
     * @returns {Promise<CallContext>}
     */
    async callVideo(phoneNumber, options = {}) {
        const sock = this._getSock()
        if (!sock.callVideo && !sock.call) {
            throw new Error('VoIP engine is not enabled in this WaSockets build.')
        }
        const cleanNumber = JidNormalizer.toPhoneNumber(phoneNumber) || phoneNumber
        const fn = sock.callVideo ? sock.callVideo.bind(sock) : (num, opts) => sock.call(num, { ...opts, isVideo: true })
        if (this.activeCall) { this.clearActiveCall() }
        const activeCall = await fn(cleanNumber, { ...options, isVideo: true })
        return this._wrapActiveCall(activeCall, {
            id: activeCall.callId,
            from: cleanNumber,
            direction: 'outbound',
            isVideo: true,
            status: 'calling'
        })
    }

    /**
     * Retorna a chamada ativa no momento ou null (com cache de instância estável sem duplicar listeners)
     * @returns {CallContext|null}
     */
    get activeCall() {
        const sock = this.client.sock
        const rawCall = sock?.activeCall
        if (!rawCall) {
            this._activeCallCtx = null
            return null
        }

        const rawInstance = rawCall.instance || rawCall
        if (this._activeCallCache.has(rawInstance)) {
            return this._activeCallCache.get(rawInstance)
        }
        if (this._activeCallCtx && this._activeCallCtx.instance === rawInstance) {
            return this._activeCallCtx
        }

        return this._wrapActiveCall(rawCall, {
            id: rawCall.callId,
            from: rawCall.peer?.pnJid || rawCall.peer?.phoneNumber || rawCall.target || '',
            direction: rawCall.direction || 'outbound',
            isVideo: Boolean(rawCall.isVideo),
            status: rawCall.state || 'active'
        })
    }

    /**
     * Limpa o estado da chamada ativa atual
     */
    clearActiveCall() {
        this._activeCallCtx = null
        const sock = this.client.sock
        if (sock?.clearActiveCall) {
            sock.clearActiveCall()
        }
    }

    /**
     * Atende uma chamada recebida diretamente pelo ID
     * @param {string} callId
     * @param {string} from
     * @param {Object} [options={}]
     * @returns {Promise<CallContext>}
     */
    async acceptCall(callId, from, options = {}) {
        const ctx = new CallContext(this.client, {
            id: callId,
            from,
            direction: 'inbound',
            isVideo: options.audioOnly === true ? false : Boolean(options.isVideo)
        })
        await ctx.accept(options)
        return ctx
    }

    /**
     * Alias para acceptCall
     * @param {string} callId
     * @param {string} from
     * @param {Object} [options={}]
     * @returns {Promise<CallContext>}
     */
    async answerCall(callId, from, options = {}) {
        return this.acceptCall(callId, from, options)
    }

    /**
     * Cria um link de chamada de áudio ou vídeo do WhatsApp
     * @param {'audio'|'video'} [type='audio']
     * @param {Object} [event]
     * @param {number} [timeoutMs]
     */
    async createCallLink(type = 'audio', event, timeoutMs) {
        const sock = this._getSock()
        if (!sock.createCallLink) {
            throw new Error('createCallLink is unavailable on the underlying socket.')
        }
        return sock.createCallLink(type, event, timeoutMs)
    }

    /**
     * Envia oferta direta (stanza) de chamada VoIP
     * @param {string} toJid
     * @param {boolean} [isVideo=false]
     */
    async offerCall(toJid, isVideo = false) {
        const sock = this._getSock()
        if (!sock.offerCall) {
            throw new Error('offerCall is unavailable on the underlying socket.')
        }
        return sock.offerCall(JidNormalizer.toJid(toJid), Boolean(isVideo))
    }

    /**
     * Encerra diretamente uma chamada via stanza XMPP
     * @param {string} callId
     * @param {string} callFrom
     * @param {string} [reason]
     */
    async terminateCall(callId, callFrom, reason) {
        const sock = this._getSock()
        if (!sock.terminateCall) {
            throw new Error('terminateCall is unavailable on the underlying socket.')
        }
        return sock.terminateCall(callId, JidNormalizer.toJid(callFrom), reason)
    }

    /**
     * Consulta tokens/endpoints de relay TURN/STUN da Meta
     */
    async getRelayTokens() {
        const sock = this._getSock()
        if (!sock.getVoIPRelayTokens) {
            throw new Error('getVoIPRelayTokens is unavailable on the underlying socket.')
        }
        return sock.getVoIPRelayTokens()
    }

    /** Alias para getRelayTokens */
    async getVoIPRelayTokens() {
        return this.getRelayTokens()
    }

    /**
     * Retorna a instância do motor WASM VoIP (inicializando sob demanda se necessário)
     */
    async getEngine() {
        const sock = this._getSock()
        if (!sock.voip?.getEngine) {
            throw new Error('VoIP engine is not enabled in this WaSockets build.')
        }
        return sock.voip.getEngine()
    }

    /**
     * Destrói explicitamente o motor WASM VoIP em execução
     */
    destroy() {
        this._activeCallCtx = null
        this.client.sock?.voip?.destroy?.()
    }

    /**
     * Cria uma ponte em tempo real (Socket.IO <-> WaClient) para softphones e dashboards VoIP
     * @param {Object} io - Instância Socket.IO Server/Namespace
     * @param {Object} [options={}]
     */
    createRealtimeBridge(io, options = {}) {
        const { VoipRealtimeBridge } = require("../../VoIP/bridge")
        return new VoipRealtimeBridge(this.client, io, options)
    }

    /**
     * Lista os monitores/telas disponíveis no host para compartilhamento de tela
     * @param {boolean} [forceRefresh=false]
     * @returns {Promise<Array>}
     */
    async listScreens(forceRefresh = false) {
        const sock = this.client.sock
        if (sock?.voip?.listScreens) {
            return sock.voip.listScreens(forceRefresh)
        }
        const { listScreens } = await import("../../VoIP/engine/index.mjs")
        return listScreens(forceRefresh)
    }

    /**
     * Rejeita uma chamada recebida
     * @param {string} callId
     * @param {string} from
     * @param {number|string} [reason=0]
     */
    async rejectCall(callId, from, reason = 0) {
        const ctx = new CallContext(this.client, { id: callId, from })
        return ctx.reject(reason)
    }

    /**
     * Atalho para rejeitar chamada aceitando objeto CallContext/oferta ou (callId, from, reason)
     * @param {Object|string} callOrId
     * @param {string|number} [fromOrReason]
     * @param {number|string} [reason=0]
     */
    async reject(callOrId, fromOrReason, reason = 0) {
        if (typeof callOrId === 'object' && callOrId !== null) {
            return this.rejectCall(callOrId.id || callOrId.callId, callOrId.from, fromOrReason ?? 0)
        }
        return this.rejectCall(callOrId, fromOrReason, reason)
    }
}

exports.VoipManager = VoipManager
exports.default = VoipManager
