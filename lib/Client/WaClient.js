"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const EventEmitter = require("events")
const { join } = require("path")
const pino = require("pino")
const { LRUCache } = require("lru-cache")
const { default: makeWASocket } = require("../Socket")
const { useMultiFileAuthState } = require("../Utils/use-multi-file-auth-state")
const { isQrTimeoutError, shouldReconnect, getReconnectDelay } = require("../Utils/reconnect")
const { Events, ConnectionStatus, CanonicalToLegacyMap, DisconnectReasons } = require("./Constants")
const {
    ConnectionStatusChange,
    QrCodeEvent,
    PairingCodeEvent,
    ConnectedEvent,
    DisconnectedEvent,
    LoggedOutEvent
} = require("./Events/ConnectionEvents")
const { MessageContext } = require("./Context/MessageContext")
const { JidNormalizer } = require("./Normalizers/JidNormalizer")
const { EventNormalizer } = require("./Normalizers/EventNormalizer")
const {
    MessageManager,
    GroupManager,
    ChannelManager,
    PresenceManager,
    ProfileManager,
    PrivacyManager,
    UserManager,
    ChatManager,
    VoipManager,
    BusinessManager,
    CommunityManager,
    LabelManager,
    ContactManager,
    StoriesManager
} = require("./Modules")
const { MemoryStorageAdapter } = require("./Storage/MemoryStorageAdapter")
const { FileStorageAdapter } = require("./Storage/FileStorageAdapter")
const { HybridStorageAdapter } = require("./Storage/HybridStorageAdapter")
const { HistoryEngine } = require("./Modules/HistoryEngine")

/**
 * WaClient - High-Level Unified WhatsApp Client
 */
class WaClient extends EventEmitter {
    /**
     * @param {Object} [options={}]
     * @param {string} [options.sessionName='default']
     * @param {string} [options.dataPath='./sessions']
     * @param {Object} [options.auth] - Optional custom auth { state, saveCreds }
     * @param {string} [options.phoneNumber] - Phone number to authenticate via Pairing Code
     * @param {boolean} [options.printQRInTerminal=true]
     * @param {boolean} [options.restartOnClose=true]
     * @param {number} [options.maxReconnectAttempts=15]
     * @param {boolean} [options.syncFullHistory=false]
     * @param {boolean} [options.markOnlineOnConnect=true]
     * @param {Object} [options.socketOptions={}] - Raw socket configuration overrides
     * @param {any} [options.logger]
     */
    constructor(options = {}) {
        super()

        this.options = {
            sessionName: 'default',
            dataPath: 'data/sessions',
            printQRInTerminal: true,
            restartOnClose: true,
            maxReconnectAttempts: 15,
            syncFullHistory: false,
            markOnlineOnConnect: true,
            socketOptions: {},
            ...options
        }

        if (!this.options.logger) {
            this.options.logger = pino({ level: this.options.loggerLevel || 'silent' })
        }

        this.sessionName = this.options.sessionName
        this.dataPath = this.options.dataPath
        this.sessionPath = join(this.dataPath, this.sessionName)
        this.logger = this.options.logger

        this.status = ConnectionStatus.IDLE
        this.sock = null
        this.authState = null
        this.saveCreds = null
        this.reconnectAttempts = 0
        this._reconnectTimer = null
        this._presenceInterval = null
        this._activeTypingHandles = new Set()
        this._isDestroyed = false
        this.isOnline = false
        this.receivedPendingNotifications = false
        this.qrCode = null
        this._recipientCache = new LRUCache({
            max: 5000,
            ttl: 1000 * 60 * 60 * 24 // 24 hours
        })

        // Specialized Domain Managers
        this.messages = new MessageManager(this)
        this.groups = new GroupManager(this)
        this.channels = new ChannelManager(this)
        this.newsletters = this.channels
        this.presence = new PresenceManager(this)
        this.profile = new ProfileManager(this)
        this.privacy = new PrivacyManager(this)
        this.users = new UserManager(this)
        this.chat = new ChatManager(this)
        this.voip = new VoipManager(this)
        this.calls = this.voip
        this.business = new BusinessManager(this)
        this.communities = new CommunityManager(this)
        this.labels = new LabelManager(this)
        this.contacts = new ContactManager(this)
        this.stories = new StoriesManager(this)
        const requestedStore = typeof options.store === 'string' ? options.store : options.storageType
        const storageOptions = options.storageOptions || {}
        const customStorePath = storageOptions.basePath || storageOptions.storePath
        if (options.store && typeof options.store === 'object') {
            this.store = options.store
        } else if (requestedStore === 'file') {
            this.store = new FileStorageAdapter({
                ...storageOptions,
                basePath: customStorePath || join(this.sessionPath, 'message_store')
            })
        } else if (requestedStore === 'memory') {
            this.store = new MemoryStorageAdapter(storageOptions)
        } else {
            // Default ('smart'): in-memory LRU for all messages + selective atomic disk store
            // for decryption-critical records (polls, events, messageSecret, recent outbound retries).
            this.store = new HybridStorageAdapter({
                ...storageOptions,
                basePath: customStorePath || this.sessionPath
            })
        }
        this.historySyncLastMessageOnly = options.historySyncLastMessageOnly
            ?? options.historySyncOptions?.lastMessageOnly
            ?? options.historyOptions?.lastMessageOnly
            ?? false
        this.historySyncFilterStatus = options.historySyncFilterStatus
            ?? options.historySyncOptions?.filterStatus
            ?? options.historyOptions?.filterStatus
            ?? 'all'
        this.historySyncStartDate = null
        this.historySyncEndDate = null
        this.historySyncMaxAgeMs = null
        this.setHistorySyncOptions({
            startDate: options.historySyncStartDate
                ?? options.historySyncOptions?.startDate
                ?? options.historyOptions?.startDate,
            endDate: options.historySyncEndDate
                ?? options.historySyncOptions?.endDate
                ?? options.historyOptions?.endDate,
            maxAgeMs: options.historySyncMaxAgeMs
                ?? options.historySyncOptions?.maxAgeMs
                ?? options.historyOptions?.maxAgeMs
        })
        this._qrAttempts = 0
        this._lastConnectedAccountId = null
        this._plugins = []
        this._middlewares = []
        if (Array.isArray(options.plugins)) {
            for (const p of options.plugins) {
                if (p) this._plugins.push({ plugin: p, options: {} })
            }
        }
    }

    /**
     * Smart emit override providing zero-overhead support for canonical and snake_case event aliases.
     * @param {string|symbol} event
     * @param {...any} args
     * @returns {boolean}
     */
    emit(event, ...args) {
        const result = super.emit(event, ...args)
        const aliases = CanonicalToLegacyMap[event]
        if (aliases && aliases.length > 0) {
            for (let i = 0; i < aliases.length; i++) {
                const alias = aliases[i]
                if (this.listenerCount(alias) > 0) {
                    super.emit(alias, ...args)
                }
            }
        }
        return result
    }

    /**
     * Connects to WhatsApp
     * @returns {Promise<this>}
     */
    async connect() {
        if (this._isDestroyed) {
            throw new Error('WaClient instance was destroyed. Create a new instance.')
        }

        this._clearReconnectTimer()
        this._cleanupSocket()
        this._setStatus(ConnectionStatus.INITIALIZING)
        this.emit(Events.INIT)

        try {
            // 1. Initialize or load auth state
            if (this.options.auth?.state && this.options.auth?.saveCreds) {
                this.authState = this.options.auth.state
                this.saveCreds = this.options.auth.saveCreds
            } else {
                const sessionFolder = join(this.options.dataPath, this.options.sessionName)
                const { state, saveCreds } = await useMultiFileAuthState(sessionFolder)
                this.authState = state
                this.saveCreds = saveCreds
            }

            this._setStatus(ConnectionStatus.CONNECTING)
            this.emit(Events.CONNECTING)

            // 2. Configure and create underlying socket
            const hasPhoneNumber = Boolean(this.options.phoneNumber)
            const voipConfig = this.options.voip === undefined
                ? { autoInit: false }
                : this.options.voip
            const { plugins: _ignoredPlugins, ...restSocketOptions } = this.options.socketOptions || {}
            const socketConfig = {
                auth: this.authState,
                printQRInTerminal: hasPhoneNumber ? false : this.options.printQRInTerminal,
                syncFullHistory: this.options.syncFullHistory,
                markOnlineOnConnect: this.options.markOnlineOnConnect,
                logger: this.options.logger || pino({ level: 'silent' }),
                voip: voipConfig,
                ...(this.options.environment ? { browser: this.options.environment } : {}),
                ...(this.options.waVersion ? { version: this.options.waVersion } : {}),
                cachedGroupMetadata: async (jid) => this.groups?._getCachedMetadata(jid),
                getMessage: async (key) => {
                    if (!key?.remoteJid || !key?.id) return undefined
                    const normalizedJid = JidNormalizer.toJid(key.remoteJid)
                    let msg = await this.store.getMessage(normalizedJid, key.id)
                    if (!msg && normalizedJid !== key.remoteJid) {
                        msg = await this.store.getMessage(key.remoteJid, key.id)
                    }
                    if (!msg) return undefined
                    if (key.fromMe === true) {
                        const storedFromMe = msg.raw?.key?.fromMe ?? msg.key?.fromMe ?? msg.fromMe ?? msg.isFromMe
                        if (storedFromMe === false) {
                            return undefined
                        }
                    }
                    return msg.raw?.message || msg.message || undefined
                },
                ...restSocketOptions
            }

            this.sock = makeWASocket(socketConfig)
            this._applyPluginsAndMiddlewares(this.sock)

            // 3. Set up credentials persistence
            this.sock.ev.on('creds.update', async (credsUpdate) => {
                this.emit(Events.CREDS_UPDATE, credsUpdate)
                if (typeof this.saveCreds === 'function') {
                    try {
                        await this.saveCreds()
                    } catch (err) {
                        this.emit(Events.ERROR, err)
                    }
                }
            })

            // 4. Set up connection lifecycle
            this._setupConnectionLifecycle()

            // 5. Bind normalized events (messages, contacts, presence)
            EventNormalizer.bindSocketEvents(this)

            // 6. Handle pairing code if configured
            if (hasPhoneNumber && !this.sock.authState.creds.registered) {
                this._handlePairingCode(this.options.phoneNumber)
            }

            return this
        } catch (error) {
            this._setStatus(ConnectionStatus.DISCONNECTED)
            this.emit(Events.ERROR, error)
            throw error
        }
    }

    _mapDisconnectStatusType(statusCode) {
        switch (statusCode) {
            case 401: return DisconnectReasons.LOGGED_OUT
            case 403: return DisconnectReasons.FORBIDDEN
            case 405: return DisconnectReasons.UNAUTHORIZED
            case 408: return DisconnectReasons.TIMED_OUT
            case 411: return DisconnectReasons.MULTIDEVICE_MISMATCH
            case 428: return DisconnectReasons.CONNECTION_CLOSED
            case 440: return DisconnectReasons.CONNECTION_REPLACED
            case 500: return DisconnectReasons.BAD_SESSION
            case 503: return DisconnectReasons.UNAVAILABLE_SERVICE
            case 515: return DisconnectReasons.RESTART_REQUIRED
            default: return DisconnectReasons.UNKNOWN
        }
    }

    /**
     * Sets up low-level connection listeners
     * @private
     */
    _setupConnectionLifecycle() {
        const currentSock = this.sock
        currentSock.ev.on('connection.update', async (update) => {
            if (this.sock !== currentSock) return
            const { connection, isOnline, receivedPendingNotifications, lastDisconnect, qr, isNewLogin } = update

            if (receivedPendingNotifications) this.receivedPendingNotifications = true
            if (isOnline) this.isOnline = true

            // QR Code issued
            if (qr) {
                this._qrAttempts = (this._qrAttempts || 0) + 1
                const qrEvent = new QrCodeEvent(qr, this._qrAttempts)
                this.qrCode = qrEvent

                const hasLegacyQrListener = this.listenerCount('pairing_code') > 0
                const hasPairingCodeQrListener = !this.options.phoneNumber && this.listenerCount(Events.PAIRING_CODE) > 0

                const dispatchQr = () => {
                    this._setStatus(ConnectionStatus.QR_READY)
                    this.emit(Events.QR_CODE, qrEvent)
                    if (hasPairingCodeQrListener) {
                        this.emit(Events.PAIRING_CODE, qrEvent)
                    }
                }

                if (hasLegacyQrListener || hasPairingCodeQrListener) {
                    qrEvent.toDataURL().then((b64) => {
                        qrEvent.base64 = b64
                        dispatchQr()
                    }).catch(() => {
                        dispatchQr()
                    })
                    return
                }

                dispatchQr()
                return
            }

            // Pairing success notification (QR scanned and validated)
            if (isNewLogin && qr === undefined) {
                this._qrAttempts = 0
                this.qrCode = null
                this.emit(Events.PAIRING_SUCCESS, update)
            }

            // Connection successfully established
            if (connection === 'open') {
                const currentAccountId = currentSock.user?.id ? JidNormalizer.toJid(currentSock.user.id) : null
                if (this._lastConnectedAccountId && currentAccountId && this._lastConnectedAccountId !== currentAccountId) {
                    await this._resetAccountState({ clearDiskSession: false })
                }
                if (currentAccountId) {
                    this._lastConnectedAccountId = currentAccountId
                }

                this.reconnectAttempts = 0
                this._qrAttempts = 0
                this.isOnline = true
                this.qrCode = null
                this._setStatus(ConnectionStatus.CONNECTED)
                this.emit(Events.CONNECTED, new ConnectedEvent(currentSock.user, {
                    environment: this.options.environment || null
                }))

                this._clearPresenceInterval()
                if (this.options.markOnlineOnConnect && this.options.keepAlivePresence !== false) {
                    const intervalMs = this.options.keepAlivePresenceIntervalMs || 30_000
                    this._presenceInterval = setInterval(() => {
                        if (this.sock?.sendPresenceUpdate) {
                            this.sock.sendPresenceUpdate('available').catch(() => {})
                        }
                    }, intervalMs)
                    if (typeof this._presenceInterval.unref === 'function') {
                        this._presenceInterval.unref()
                    }
                }
            }

            // Connection closed or dropped
            if (connection === 'close') {
                this._clearPresenceInterval()
                this._clearActiveTypingHandles()
                this.isOnline = false
                this.qrCode = null

                const error = lastDisconnect?.error
                const statusCode = error?.output?.statusCode || error?.statusCode
                const statusType = this._mapDisconnectStatusType(statusCode)

                // Mandatory post-pairing stream restart (515): reconnect immediately even if restartOnClose is false
                if (statusCode === 515 && !this._isDestroyed) {
                    this.connect().catch((err) => {
                        this.emit(Events.ERROR, err)
                    })
                    return
                }

                const isQrTimeout = isQrTimeoutError(error)
                const canReconnect = shouldReconnect(error)
                const isFatal = [401, 403, 405, 500].includes(statusCode) || (!canReconnect && !isQrTimeout)

                // Auto-cleanup corrupted session files and in-memory account state on fatal disconnection
                if (isFatal) {
                    await this._resetAccountState({ clearDiskSession: true })
                    this._lastConnectedAccountId = null
                }

                if (!canReconnect) {
                    const disconnectedEvent = new DisconnectedEvent({
                        error,
                        details: error,
                        statusCode,
                        statusType,
                        willReconnect: false
                    })
                    if (isQrTimeout) {
                        this._setStatus(ConnectionStatus.DISCONNECTED, disconnectedEvent)
                        this.emit(Events.DISCONNECTED, disconnectedEvent)
                    } else {
                        this._setStatus(ConnectionStatus.LOGGED_OUT, disconnectedEvent)
                        this.emit(Events.LOGGED_OUT, new LoggedOutEvent(error))
                        this.emit(Events.DISCONNECTED, disconnectedEvent)
                    }
                } else if (this.options.restartOnClose && !this._isDestroyed) {
                    this._scheduleReconnect(error, statusCode, statusType)
                } else {
                    const disconnectedEvent = new DisconnectedEvent({
                        error,
                        details: error,
                        statusCode,
                        statusType,
                        willReconnect: false
                    })
                    this._setStatus(ConnectionStatus.DISCONNECTED, disconnectedEvent)
                    this.emit(Events.DISCONNECTED, disconnectedEvent)
                }
            }
        })
    }

    /**
     * Handles pairing code requests
     * @private
     */
    _handlePairingCode(phoneNumber) {
        const cleanNumber = JidNormalizer.toPhoneNumber(phoneNumber)
        if (!cleanNumber) return

        const attemptPairing = async (retryCount = 0) => {
            if (this._isDestroyed || !this.sock || this.sock.authState.creds.registered) return

            try {
                this._setStatus(ConnectionStatus.PAIRING_READY)
                const code = await this.sock.requestPairingCode(cleanNumber)
                this.emit(Events.PAIRING_CODE, new PairingCodeEvent(code))
            } catch (err) {
                if (retryCount < 3 && !this._isDestroyed) {
                    setTimeout(() => attemptPairing(retryCount + 1), 3000)
                } else {
                    this.emit(Events.ERROR, err)
                }
            }
        }

        // Slight delay to ensure socket handshake allows pairing node
        setTimeout(() => attemptPairing(0), 2000)
    }

    /**
     * Schedules reconnection with exponential backoff and jitter
     * @private
     */
    _scheduleReconnect(error, statusCode, statusType) {
        const code = statusCode ?? error?.output?.statusCode ?? error?.statusCode
        const type = statusType ?? this._mapDisconnectStatusType(code)

        if (this.reconnectAttempts >= this.options.maxReconnectAttempts) {
            const disconnectedEvent = new DisconnectedEvent({
                error,
                details: error,
                statusCode: code,
                statusType: type,
                willReconnect: false,
                reason: 'Max reconnect attempts exceeded'
            })
            this._setStatus(ConnectionStatus.DISCONNECTED, disconnectedEvent)
            this.emit(Events.DISCONNECTED, disconnectedEvent)
            return
        }

        this.reconnectAttempts++
        const delayMs = getReconnectDelay(this.reconnectAttempts, {
            statusCode: code
        })

        const disconnectedEvent = new DisconnectedEvent({
            error,
            details: error,
            statusCode: code,
            statusType: type,
            willReconnect: true,
            attempt: this.reconnectAttempts,
            delayMs
        })
        this._setStatus(ConnectionStatus.RECONNECTING, disconnectedEvent)
        this.emit(Events.DISCONNECTED, disconnectedEvent)

        this._clearReconnectTimer()
        this._reconnectTimer = setTimeout(() => {
            if (!this._isDestroyed) {
                this.connect().catch((err) => {
                    this.emit(Events.ERROR, err)
                })
            }
        }, delayMs)
        if (typeof this._reconnectTimer.unref === 'function') {
            this._reconnectTimer.unref()
        }
    }

    /**
     * Updates internal status and emits STATUS_CHANGE event
     * @private
     */
    _setStatus(newStatus, details) {
        const previousStatus = this.status
        if (previousStatus === newStatus) return

        this.status = newStatus
        const change = new ConnectionStatusChange(newStatus, previousStatus)
        if (details !== undefined) {
            this.emit(Events.STATUS_CHANGE, change, details)
        } else {
            this.emit(Events.STATUS_CHANGE, change)
        }
    }

    _clearReconnectTimer() {
        if (this._reconnectTimer) {
            clearTimeout(this._reconnectTimer)
            this._reconnectTimer = null
        }
    }

    _clearPresenceInterval() {
        if (this._presenceInterval) {
            clearInterval(this._presenceInterval)
            this._presenceInterval = null
        }
    }

    _clearActiveTypingHandles() {
        if (!this._activeTypingHandles || this._activeTypingHandles.size === 0) return
        for (const cleanup of Array.from(this._activeTypingHandles)) {
            try { cleanup() } catch {}
        }
        this._activeTypingHandles.clear()
    }

    _cleanupSocket() {
        this._clearPresenceInterval()
        this._clearActiveTypingHandles()
        const prevSock = this.sock
        if (!prevSock) return
        this.sock = null
        try {
            prevSock.ev?.removeAllListeners?.()
        } catch {}
        try {
            prevSock.end?.(undefined)
        } catch {}
    }

    /**
     * Resolves a user recipient JID using an LRU cache backed by onWhatsApp
     * (handles regional numbering variants such as Brazilian 9th-digit normalization)
     * @private
     * @param {string} targetJid
     * @returns {Promise<string>}
     */
    async _resolveRecipientJid(targetJid) {
        if (!targetJid || !targetJid.endsWith('@s.whatsapp.net')) {
            return targetJid
        }
        const cached = this._recipientCache.get(targetJid)
        if (cached) {
            return cached
        }
        if (typeof this.sock?.onWhatsApp !== 'function') {
            return targetJid
        }
        try {
            const cleanNumber = JidNormalizer.toPhoneNumber(targetJid)
            if (!cleanNumber) return targetJid
            const results = await this.sock.onWhatsApp(cleanNumber)
            if (Array.isArray(results) && results[0]?.exists && results[0]?.jid) {
                const resolved = JidNormalizer.toJid(results[0].jid)
                this._recipientCache.set(targetJid, resolved)
                if (resolved !== targetJid) {
                    this._recipientCache.set(resolved, resolved)
                }
                return resolved
            }
        } catch {}
        return targetJid
    }

    /**
     * Sends a message to a recipient
     * @param {string} jid - Destination phone number or JID
     * @param {Object} content - Message content object
     * @param {Object} [options={}] - Additional options (quoted, etc.)
     */
    async sendMessage(jid, content, options = {}) {
        if (!this.sock) {
            throw new Error('Cannot send message: socket is not connected.')
        }
        let targetJid = JidNormalizer.toJid(jid)
        const isControlPayload = Boolean(
            content && (content.react || content.delete || content.edit || content.pin)
        )
        const shouldResolve = !isControlPayload
            && options.validateRecipient !== false
            && this.options.validateRecipient !== false
            && targetJid.endsWith('@s.whatsapp.net')

        if (shouldResolve) {
            targetJid = await this._resolveRecipientJid(targetJid)
        }

        if (options.composing && this.sock.sendPresenceUpdate) {
            await this.sock.sendPresenceUpdate('composing', targetJid).catch(() => { })
            if (options.composing.timeout) {
                await new Promise((resolve) => setTimeout(resolve, options.composing.timeout))
            }
        }
        if (options.recording && this.sock.sendPresenceUpdate) {
            await this.sock.sendPresenceUpdate('recording', targetJid).catch(() => { })
            if (options.recording.timeout) {
                await new Promise((resolve) => setTimeout(resolve, options.recording.timeout))
            }
        }
        const sent = await this.sock.sendMessage(targetJid, content, options)
        if (!sent) return sent
        const ctx = new MessageContext(this, sent)
        if (this.store?.saveMessage) {
            await this.store.saveMessage(targetJid, ctx).catch(() => { })
        }
        return ctx
    }

    /**
     * Sends an interactive message, buttons, list or card
     * @param {string} jid
     * @param {Object|InteractiveMessage} interactiveOrBuilder
     * @param {Object} [options={}]
     */
    async sendInteractive(jid, interactiveOrBuilder, options = {}) {
        const payload = typeof interactiveOrBuilder?.build === 'function'
            ? interactiveOrBuilder.build()
            : interactiveOrBuilder
        return this.sendMessage(jid, payload, options)
    }

    /**
     * Sends a poll to a user or group
     * @param {string} jid
     * @param {Object|PollBuilder} pollOrBuilder
     * @param {Object} [options={}]
     */
    async sendPoll(jid, pollOrBuilder, options = {}) {
        const payload = typeof pollOrBuilder?.build === 'function'
            ? pollOrBuilder.build()
            : pollOrBuilder
        return this.sendMessage(jid, payload, options)
    }

    /**
     * Sends a group event invitation
     * @param {string} jid
     * @param {Object|EventBuilder} eventOrBuilder
     * @param {Object} [options={}]
     */
    async sendEvent(jid, eventOrBuilder, options = {}) {
        const payload = typeof eventOrBuilder?.build === 'function'
            ? eventOrBuilder.build()
            : eventOrBuilder
        return this.sendMessage(jid, payload, options)
    }

    /**
     * Starts typing (composing) state with automatic safety timeout to prevent leaked intervals
     * @param {string} jid
     * @param {Object} [options={}]
     * @param {number} [options.maxDurationMs=30000]
     * @returns {{ stop: () => Promise<void> }}
     */
    startTyping(jid, options = {}) {
        const targetJid = JidNormalizer.toJid(jid)
        const maxDurationMs = Number(options.maxDurationMs ?? 30_000)
        const send = () => {
            if (this.sock?.sendPresenceUpdate) {
                this.sock.sendPresenceUpdate('composing', targetJid).catch(() => { })
            }
        }
        send()
        let stopped = false
        const interval = setInterval(send, 2500)
        if (typeof interval.unref === 'function') interval.unref()

        let autoStopTimer = null
        const clearTimers = () => {
            if (stopped) return
            stopped = true
            clearInterval(interval)
            if (autoStopTimer) {
                clearTimeout(autoStopTimer)
                autoStopTimer = null
            }
            this._activeTypingHandles.delete(clearTimers)
        }
        this._activeTypingHandles.add(clearTimers)

        const stop = async () => {
            clearTimers()
            if (this.sock?.sendPresenceUpdate) {
                await this.sock.sendPresenceUpdate('paused', targetJid).catch(() => { })
            }
        }

        if (maxDurationMs > 0) {
            autoStopTimer = setTimeout(() => {
                stop().catch(() => { })
            }, maxDurationMs)
            if (typeof autoStopTimer.unref === 'function') autoStopTimer.unref()
        }

        return { stop }
    }

    /**
     * Starts voice recording state with automatic safety timeout to prevent leaked intervals
     * @param {string} jid
     * @param {Object} [options={}]
     * @param {number} [options.maxDurationMs=30000]
     * @returns {{ stop: () => Promise<void> }}
     */
    startRecording(jid, options = {}) {
        const targetJid = JidNormalizer.toJid(jid)
        const maxDurationMs = Number(options.maxDurationMs ?? 30_000)
        const send = () => {
            if (this.sock?.sendPresenceUpdate) {
                this.sock.sendPresenceUpdate('recording', targetJid).catch(() => { })
            }
        }
        send()
        let stopped = false
        const interval = setInterval(send, 2500)
        if (typeof interval.unref === 'function') interval.unref()

        let autoStopTimer = null
        const clearTimers = () => {
            if (stopped) return
            stopped = true
            clearInterval(interval)
            if (autoStopTimer) {
                clearTimeout(autoStopTimer)
                autoStopTimer = null
            }
            this._activeTypingHandles.delete(clearTimers)
        }
        this._activeTypingHandles.add(clearTimers)

        const stop = async () => {
            clearTimers()
            if (this.sock?.sendPresenceUpdate) {
                await this.sock.sendPresenceUpdate('paused', targetJid).catch(() => { })
            }
        }

        if (maxDurationMs > 0) {
            autoStopTimer = setTimeout(() => {
                stop().catch(() => { })
            }, maxDurationMs)
            if (typeof autoStopTimer.unref === 'function') autoStopTimer.unref()
        }

        return { stop }
    }

    /**
     * Verifies if a phone number or JID exists on WhatsApp
     * @param {string} jidOrNumber
     * @returns {Promise<{ exists: boolean, jid: string } | null>}
     */
    async isOnWhatsApp(jidOrNumber) {
        if (!this.sock?.onWhatsApp) {
            throw new Error('Socket is not connected.')
        }
        const cleanNumber = JidNormalizer.toPhoneNumber(jidOrNumber) || jidOrNumber
        const results = await this.sock.onWhatsApp(cleanNumber)
        if (Array.isArray(results) && results.length > 0) {
            return {
                exists: Boolean(results[0]?.exists),
                jid: results[0]?.jid || ''
            }
        }
        return null
    }

    /**
     * Configures filter options for message history synchronization
     * @param {Object} options
     * @param {boolean} [options.lastMessageOnly] - If true, only syncs the latest message per chat
     * @param {'all'|'read'|'unread'} [options.filterStatus] - Filter messages by status
     * @param {Date|number|string|null} [options.startDate] - Inclusive lower bound for message timestamp (Date, ISO string, Unix s/ms, or null to clear)
     * @param {Date|number|string|null} [options.endDate] - Inclusive upper bound for message timestamp (Date, ISO string, Unix s/ms, or null to clear)
     * @param {number|null} [options.maxAgeMs] - Rolling window in milliseconds from now (e.g. 7 * 86400_000 for last 7 days, or null to clear)
     */
    setHistorySyncOptions({ lastMessageOnly, filterStatus, startDate, endDate, maxAgeMs } = {}) {
        if (lastMessageOnly !== undefined) {
            this.historySyncLastMessageOnly = Boolean(lastMessageOnly)
        }
        if (filterStatus !== undefined && ['all', 'read', 'unread'].includes(filterStatus)) {
            this.historySyncFilterStatus = filterStatus
        }
        if (startDate !== undefined) {
            const ms = HistoryEngine.parseTimestampMs(startDate)
            this.historySyncStartDate = ms !== null ? new Date(ms) : null
        }
        if (endDate !== undefined) {
            const ms = HistoryEngine.parseTimestampMs(endDate)
            this.historySyncEndDate = ms !== null ? new Date(ms) : null
        }
        if (maxAgeMs !== undefined) {
            const parsed = Number(maxAgeMs)
            this.historySyncMaxAgeMs = (maxAgeMs !== null && Number.isFinite(parsed) && parsed > 0) ? parsed : null
        }
    }

    /**
     * Retorna o perfil completo do usuário autenticado incluindo grupos e canais.
     * Se um jid for fornecido, verifica se o jid corresponde ao usuário autenticado.
     * @param {string} [jid]
     * @returns {Promise<Object|boolean|null>}
     */
    async itsMe(jid) {
        if (!this.sock?.user) return jid ? false : null
        const myJid = JidNormalizer.toJid(this.sock.user.id)
        if (jid) {
            return JidNormalizer.toJid(jid) === myJid
        }
        const me = await this.contacts.normalize({ key: { remoteJid: myJid, fromMe: true } })

        // Obtém o recado (slogan/about) da própria conta diretamente via sock.fetchStatus
        const myStatus = await this.sock.fetchStatus(myJid).catch(() => null)
        const first = Array.isArray(myStatus) && myStatus[0] ? myStatus[0] : null
        me.slogan = first?.status?.status || (first?.status ? String(first.status) : null)

        // Consulta e enriquece perfil de negócio caso a conta seja WhatsApp Business
        const bizProfile = await this.users.getBusinessProfile(myJid).catch(() => null)
        if (bizProfile) {
            me.isBusiness = true
            me.type = 'business'
            me.businessProfile = bizProfile
            me.metadata = bizProfile
            this.contacts.set(myJid, me)
        }

        me.environment = this.options.environment || ['Mac OS', 'Chrome', '144.0.7559.110']
        me.groups = await this.groups.getAllGroups().catch(() => [])
        me.newsletters = this.channels?.listSubscribed ? await this.channels.listSubscribed().catch(() => []) : []
        return me
    }

    /**
     * Consulta status / recado de usuários via USync diretamente pelo socket
     * @param {...string} jids
     * @returns {Promise<Array<Object>>}
     */
    async fetchStatus(...jids) {
        if (!this.sock?.fetchStatus) return []
        return this.sock.fetchStatus(...jids)
    }

    /**
     * Notifica estado "digitando" pontual para um destinatário (sem criar intervalos infinitos).
     * Se `durationMs` for informado, envia 'paused' automaticamente após o prazo.
     * @param {string} jid
     * @param {number} [durationMs]
     * @returns {Promise<void>}
     */
    async composing(jid, durationMs) {
        if (!this.sock?.sendPresenceUpdate) return
        const targetJid = JidNormalizer.toJid(jid)
        await this.sock.sendPresenceUpdate('composing', targetJid).catch(() => { })
        if (typeof durationMs === 'number' && durationMs > 0) {
            const timer = setTimeout(() => {
                if (this.sock?.sendPresenceUpdate) {
                    this.sock.sendPresenceUpdate('paused', targetJid).catch(() => { })
                }
            }, durationMs)
            if (typeof timer.unref === 'function') timer.unref()
        }
    }

    /**
     * Descriptografa votos de enquete (suporta parâmetros explícitos ou resolução automática via store/LID)
     * @param {Object} voteOrPollUpdate
     * @param {Object} [voteParams={}]
     */
    async decryptPollVote(voteOrPollUpdate, voteParams = {}) {
        const crypto = require("crypto")
        const { decryptPollVote } = require("../Utils/process-message")
        const { jidNormalizedUser } = require("../WABinary")
        const { getKeyAuthor } = require("../Utils/generics")

        const voteNode = voteOrPollUpdate?.vote || voteOrPollUpdate
        if (!voteNode?.encPayload || !voteNode?.encIv) {
            throw new Error('Invalid encrypted poll vote payload')
        }

        const creationMsgKey = voteParams.creationMsgKey || voteOrPollUpdate?.pollCreationMessageKey
        let pollEncKey = voteParams.pollEncKey
        let pollMsg = null

        if (creationMsgKey && this.store?.getMessage) {
            const candidateJids = [
                voteParams.chatId ? JidNormalizer.toJid(voteParams.chatId) : null,
                voteParams.voterKey?.remoteJidAlt ? JidNormalizer.toJid(voteParams.voterKey.remoteJidAlt) : null,
                voteParams.voterKey?.remoteJid,
                voteParams.sender ? JidNormalizer.toJid(voteParams.sender) : null,
                JidNormalizer.toJid(creationMsgKey.remoteJid),
                creationMsgKey.remoteJid
            ].filter(Boolean)

            for (const cJid of candidateJids) {
                pollMsg = await this.store.getMessage(cJid, creationMsgKey.id)
                if (pollMsg) break
            }

            if (!pollEncKey && pollMsg) {
                pollEncKey = pollMsg?.raw?.message?.messageContextInfo?.messageSecret
                    || pollMsg?.message?.messageContextInfo?.messageSecret
                    || pollMsg?.raw?.messageContextInfo?.messageSecret
                    || pollMsg?.messageContextInfo?.messageSecret
            }
        }

        if (!pollEncKey) {
            throw new Error('Missing poll encryption key (messageSecret). Poll creation message not found in store.')
        }

        const meLid = jidNormalizedUser(this.sock?.user?.lid || this.sock?.user?.id || '')
        const mePn = jidNormalizedUser(this.sock?.user?.id || '')
        const creatorKey = pollMsg?.raw?.key || pollMsg?.key || creationMsgKey
        const pollMsgId = voteParams.pollMsgId || creationMsgKey?.id

        const creatorCandidates = Array.from(new Set([
            voteParams.pollCreatorJid,
            creatorKey ? getKeyAuthor(creatorKey, meLid) : null,
            meLid,
            mePn
        ].filter(Boolean)))

        const voterCandidates = Array.from(new Set([
            voteParams.voterKey ? getKeyAuthor(voteParams.voterKey, meLid) : null,
            voteParams.voterKey?.remoteJid,
            voteParams.voterKey?.remoteJidAlt,
            voteParams.voterKey?.participant,
            voteParams.voterKey?.participantAlt,
            voteParams.voterJid,
            voteParams.sender ? JidNormalizer.toJid(voteParams.sender) : null
        ].filter(Boolean)))

        let decrypted = null
        let lastErr = null
        for (const cJid of creatorCandidates) {
            for (const vJid of voterCandidates) {
                try {
                    decrypted = decryptPollVote(voteNode, {
                        pollEncKey,
                        pollCreatorJid: cJid,
                        pollMsgId,
                        voterJid: vJid
                    })
                    break
                } catch (err) {
                    lastErr = err
                }
            }
            if (decrypted) break
        }

        if (!decrypted) {
            throw lastErr || new Error('Failed to decrypt poll vote')
        }

        // Mapeia os hashes SHA-256 selecionados para os nomes legíveis das opções da enquete
        const rawPollContent = pollMsg?.raw?.message || pollMsg?.message || {}
        const pollCreation = rawPollContent.pollCreationMessage
            || rawPollContent.pollCreationMessageV2
            || rawPollContent.pollCreationMessageV3
            || rawPollContent.pollCreationMessageV4
            || rawPollContent.pollCreationMessageV5
            || null

        let selectedOptionNames = []
        if (pollCreation?.options && Array.isArray(decrypted.selectedOptions)) {
            const hashToName = new Map()
            for (const opt of pollCreation.options) {
                if (opt?.optionName) {
                    const hashHex = crypto.createHash('sha256').update(Buffer.from(opt.optionName)).digest('hex')
                    hashToName.set(hashHex, opt.optionName)
                }
            }
            selectedOptionNames = decrypted.selectedOptions
                .map(buf => hashToName.get(Buffer.from(buf).toString('hex')))
                .filter(Boolean)
        }

        return {
            selectedOptions: decrypted.selectedOptions || [],
            selectedOptionNames,
            pollName: pollCreation?.name || null,
            pollCreationMessageKey: creationMsgKey || null,
            raw: decrypted
        }
    }

    /**
     * Agrega votos de mensagens de enquete
     * @param {Object} pollParams
     */
    getAggregateVotesInPollMessage(pollParams) {
        const { getAggregateVotesInPollMessage } = require("../Utils/messages")
        const meId = pollParams?.meId || this.sock?.user?.id
        return getAggregateVotesInPollMessage(pollParams, meId)
    }

    /**
     * Descriptografa resposta a convite de evento (RSVP)
     * @param {Object} encEventResponse - Nó encEventResponseMessage ou payload com encPayload e encIv
     * @param {Object} [options={}] - Parâmetros opcionais (eventEncKey, creationMsgKey, etc.)
     */
    async decryptEventResponse(encEventResponse, options = {}) {
        const { decryptEventResponse } = require("../Utils/process-message")
        const { jidNormalizedUser } = require("../WABinary")

        const encNode = encEventResponse?.encEventResponseMessage || encEventResponse
        if (!encNode?.encPayload || !encNode?.encIv) {
            throw new Error('Invalid encrypted event response payload')
        }

        const creationMsgKey = options.creationMsgKey || encNode.eventCreationMessageKey
        let eventEncKey = options.eventEncKey
        let eventMsg = null

        // Se a chave do evento não foi fornecida, tenta buscar da mensagem original no store
        if (creationMsgKey && this.store?.getMessage) {
            const candidateJids = [
                options.chatId ? JidNormalizer.toJid(options.chatId) : null,
                options.responderKey?.remoteJidAlt ? JidNormalizer.toJid(options.responderKey.remoteJidAlt) : null,
                options.responderKey?.remoteJid,
                options.sender ? JidNormalizer.toJid(options.sender) : null,
                JidNormalizer.toJid(creationMsgKey.remoteJid),
                creationMsgKey.remoteJid
            ].filter(Boolean)

            if (creationMsgKey.remoteJid?.endsWith('@lid') && this.users?.getPnForLid) {
                const pn = await this.users.getPnForLid(creationMsgKey.remoteJid).catch(() => null)
                if (pn) candidateJids.push(pn)
            }

            for (const cJid of candidateJids) {
                eventMsg = await this.store.getMessage(cJid, creationMsgKey.id)
                if (eventMsg) break
            }

            if (!eventEncKey) {
                eventEncKey = eventMsg?.raw?.message?.messageContextInfo?.messageSecret
                    || eventMsg?.message?.messageContextInfo?.messageSecret
                    || eventMsg?.raw?.messageContextInfo?.messageSecret
                    || eventMsg?.messageContextInfo?.messageSecret
            }
        }

        if (!eventEncKey) {
            throw new Error('Missing event encryption key (messageSecret). Event creation message not found in store.')
        }

        const { getKeyAuthor } = require("../Utils/generics")
        const meLid = jidNormalizedUser(this.sock?.user?.lid || this.sock?.user?.id || '')
        const mePn = jidNormalizedUser(this.sock?.user?.id || '')
        const creatorKey = eventMsg?.raw?.key || eventMsg?.key || creationMsgKey
        const primaryCreator = options.eventCreatorJid || getKeyAuthor(creatorKey, meLid)
        const primaryResponder = options.responderKey
            ? getKeyAuthor(options.responderKey, meLid)
            : (options.responderJid || options.sender || meLid)
        const eventMsgId = creationMsgKey?.id || options.eventMsgId

        const creatorCandidates = Array.from(new Set([
            primaryCreator,
            meLid,
            mePn
        ].filter(Boolean)))

        const responderCandidates = Array.from(new Set([
            primaryResponder,
            options.responderKey?.remoteJid,
            options.responderKey?.remoteJidAlt,
            options.responderKey?.participant,
            options.responderKey?.participantAlt,
            options.sender ? JidNormalizer.toJid(options.sender) : null
        ].filter(Boolean)))

        let decrypted = null
        let lastErr = null
        for (const cJid of creatorCandidates) {
            for (const rJid of responderCandidates) {
                try {
                    decrypted = decryptEventResponse(encNode, {
                        eventEncKey,
                        eventCreatorJid: cJid,
                        eventMsgId,
                        responderJid: rJid
                    })
                    break
                } catch (err) {
                    lastErr = err
                }
            }
            if (decrypted) break
        }

        if (!decrypted) {
            throw lastErr || new Error('Failed to decrypt event response')
        }

        const statusMap = { 0: 'UNKNOWN', 1: 'GOING', 2: 'NOT_GOING', 3: 'MAYBE' }
        const labelMap = { 0: 'Desconhecido', 1: 'Confirmado (Vou)', 2: 'Recusado (Não vou)', 3: 'Talvez' }
        const statusCode = decrypted.response || 0
        const status = statusMap[statusCode] || 'UNKNOWN'

        return {
            eventMessageId: eventMsgId,
            eventCreationMessageKey: creationMsgKey,
            status,
            statusCode,
            statusLabel: labelMap[statusCode] || 'Desconhecido',
            isAttending: statusCode === 1,
            extraGuests: decrypted.extraGuestCount || 0,
            timestampMs: Number(decrypted.timestampMs || Date.now()),
            timestamp: new Date(Number(decrypted.timestampMs || Date.now())),
            raw: decrypted
        }
    }

    /**
     * Agrega todas as respostas de um evento (RSVP)
     * @param {Object} eventParams
     */
    getAggregateResponsesInEventMessage(eventParams) {
        const { getAggregateResponsesInEventMessage } = require("../Utils/messages")
        const meLid = eventParams?.meLid || this.sock?.user?.lid || this.sock?.user?.id
        return getAggregateResponsesInEventMessage(eventParams, meLid)
    }

    /**
     * Recupera histórico remoto de mensagens a partir de uma mensagem âncora
     * @param {Object} oldMsg - Mensagem âncora contendo `key` e `messageTimestamp`
     * @param {number} [limit=50]
     */
    async getMessages(oldMsg, limit = 50) {
        if (!this.sock?.fetchMessageHistory) {
            throw new Error('Socket is not connected or fetchMessageHistory is unavailable.')
        }
        if (!oldMsg || !oldMsg.key || !oldMsg.messageTimestamp) {
            return { error: 'INITIAL_MESSAGE_NOT_FOUND' }
        }
        return this.sock.fetchMessageHistory(limit, oldMsg.key, oldMsg.messageTimestamp)
    }

    /**
     * Normaliza um JID de usuário removendo sufixos de dispositivo
     * @param {string} id
     * @returns {string}
     */
    jidNormalizedUser(id) {
        return JidNormalizer.toJid(id)
    }

    /**
     * Efetua download binário do conteúdo de mídia de uma mensagem bruta
     * @param {Object} content
     * @param {string} type
     * @param {Object} [options]
     */
    async downloadContentFromMessage(content, type, options) {
        const { downloadContentFromMessage } = require("../Utils/messages-media")
        return downloadContentFromMessage(content, type, options)
    }

    /**
     * Retorna o tipo de conteúdo de uma mensagem bruta
     * @param {Object} message
     * @returns {string|undefined}
     */
    getContentType(message) {
        const { getContentType } = require("../Utils/messages")
        return getContentType(message)
    }

    /**
     * Closes the connection gracefully without deleting credentials.
     * Instance remains reusable via connect()/reconnect() unless { destroy: true } is passed.
     * @param {Object} [options={}]
     * @param {boolean} [options.destroy=false]
     */
    async disconnect(options = {}) {
        if (options?.destroy === true) {
            this._isDestroyed = true
        }
        this._clearReconnectTimer()
        this.isOnline = false
        this.qrCode = null
        this._setStatus(ConnectionStatus.DISCONNECTED)
        this._cleanupSocket()
        if (typeof this.store?.flush === 'function') {
            await this.store.flush().catch(() => { })
        }
    }

    /**
     * Reconecta a instância (fecha socket atual, limpa timers e inicia nova conexão)
     * @returns {Promise<this>}
     */
    async reconnect() {
        this._isDestroyed = false
        this._clearReconnectTimer()
        this._cleanupSocket()
        return this.connect()
    }

    /** Alias para reconnect() */
    async restart() {
        return this.reconnect()
    }

    /**
     * Destrói permanentemente a instância do WaClient, motor VoIP, timers e listeners
     */
    async destroy() {
        this._isDestroyed = true
        try { this.voip?.destroy?.() } catch {}
        await this.disconnect({ destroy: true })
        this.removeAllListeners()
    }

    async _resetAccountState({ clearDiskSession = false } = {}) {
        try {
            this.contacts?.clear?.()
        } catch {}
        try {
            this.groups?._metadataCache?.clear?.()
        } catch {}
        try {
            this._recipientCache?.clear?.()
        } catch {}
        if (typeof this.store?.clear === 'function') {
            await this.store.clear().catch(() => {})
        }
        if (clearDiskSession && this.options.cleanSessionOnLogout !== false && !this.options.auth?.state) {
            try {
                const sessionFolder = join(this.options.dataPath, this.options.sessionName)
                const { promises: fs } = require("fs")
                await fs.rm(sessionFolder, { recursive: true, force: true })
            } catch {}
        }
    }

    /**
     * Logs out from WhatsApp and revokes device credentials.
     * Instance remains reusable for re-pairing via connect() or { reconnect: true }.
     * @param {Object} [options={}]
     * @param {boolean} [options.reconnect=false]
     * @param {string} [options.reason='WaClient Intentional Logout']
     */
    async logout(options = {}) {
        const opts = typeof options === 'string' ? { reason: options } : (options || {})
        this._clearReconnectTimer()
        this.isOnline = false
        this.qrCode = null
        this._setStatus(ConnectionStatus.LOGGED_OUT)
        const currentSock = this.sock
        if (currentSock) {
            try {
                await currentSock.logout(opts.reason || 'WaClient Intentional Logout')
            } finally {
                this._cleanupSocket()
            }
        }
        await this._resetAccountState({ clearDiskSession: true })
        this._lastConnectedAccountId = null
        if (opts.reconnect) {
            await this.connect()
        }
    }

    // ─── Plugins & Middlewares (resilientes a reconexões) ────────────────────
    _applyPluginsAndMiddlewares(sock) {
        if (!sock) return
        for (const entry of this._plugins) {
            try {
                sock.use?.(entry.plugin, entry.options)
            } catch (err) {
                this.emit(Events.ERROR, err)
            }
        }
        for (const mw of this._middlewares) {
            try {
                mw.currentUnregister = sock.registerMiddleware?.(mw.hook, mw.fn) || null
            } catch (err) {
                this.emit(Events.ERROR, err)
            }
        }
    }

    /**
     * Instala um plugin no WaClient (aplicado imediatamente e re-aplicado a cada reconexão)
     * @param {Object|Function} plugin
     * @param {Object} [options={}]
     * @returns {this}
     */
    use(plugin, options = {}) {
        if (!plugin) return this
        if (typeof plugin === 'object' && plugin.name && this.hasPlugin(plugin.name)) {
            throw new Error(`Plugin with name "${plugin.name}" is already registered`)
        }
        this._plugins.push({ plugin, options })
        if (this.sock?.use) {
            this.sock.use(plugin, options)
        }
        return this
    }

    /**
     * Registra um middleware de ciclo de vida/mensagem (re-aplicado automaticamente em reconexões)
     * @param {'beforeSendMessage'|'afterSendMessage'|'beforeRecvMessage'|'afterRecvMessage'|'connectionUpdate'} hook
     * @param {Function} fn
     * @returns {Function} unregister
     */
    registerMiddleware(hook, fn) {
        const entry = { hook, fn, currentUnregister: null }
        this._middlewares.push(entry)
        if (this.sock?.registerMiddleware) {
            entry.currentUnregister = this.sock.registerMiddleware(hook, fn)
        }
        return () => {
            this._middlewares = this._middlewares.filter((m) => m !== entry)
            try { entry.currentUnregister?.() } catch {}
            entry.currentUnregister = null
        }
    }

    hasPlugin(name) {
        if (this.sock?.hasPlugin) return this.sock.hasPlugin(name)
        return this._plugins.some((p) => p.plugin?.name === name)
    }

    getPlugin(name) {
        if (this.sock?.plugins?.getPlugin) return this.sock.plugins.getPlugin(name)
        const found = this._plugins.find((p) => p.plugin?.name === name)
        return found ? { plugin: found.plugin, options: found.options } : undefined
    }

    listPlugins() {
        if (this.sock?.listPlugins) return this.sock.listPlugins()
        return this._plugins.map((entry, idx) => ({
            name: entry.plugin?.name || `plugin_${idx + 1}`,
            registeredAt: 0,
            version: entry.plugin?.version || '1.0.0',
            description: entry.plugin?.description || ''
        }))
    }

    get plugins() {
        return this.sock?.plugins || null
    }

    // ─── Sessão Signal, Conexão & Protocolo (Escape Hatches) ─────────────────
    async isOnWhatsAppBatch(...phones) {
        if (!this.sock?.onWhatsApp) {
            throw new Error('Socket is not connected.')
        }
        const cleaned = phones.flat().map((p) => JidNormalizer.toPhoneNumber(p) || p).filter(Boolean)
        if (!cleaned.length) return []
        const res = await this.sock.onWhatsApp(...cleaned)
        return Array.isArray(res) ? res : []
    }

    async repairSession(jid) {
        if (!this.sock?.repairSession) {
            throw new Error('Socket is not connected or repairSession is unavailable.')
        }
        return this.sock.repairSession(JidNormalizer.toJid(jid))
    }

    async assertSessions(jids = [], force = false) {
        if (!this.sock?.assertSessions) {
            throw new Error('Socket is not connected or assertSessions is unavailable.')
        }
        const list = (Array.isArray(jids) ? jids : [jids]).map(JidNormalizer.toJid)
        return this.sock.assertSessions(list, Boolean(force))
    }

    async waitForConnectionUpdate(check, timeoutMs) {
        if (!this.sock?.waitForConnectionUpdate) {
            throw new Error('Socket is not connected.')
        }
        return this.sock.waitForConnectionUpdate(check, timeoutMs)
    }

    async waitForConnected(timeoutMs = 30000) {
        if (this.isConnected) return true
        return new Promise((resolve, reject) => {
            let timer = null
            const onConnected = () => {
                if (timer) clearTimeout(timer)
                resolve(true)
            }
            if (timeoutMs > 0) {
                timer = setTimeout(() => {
                    this.off(Events.CONNECTED, onConnected)
                    reject(new Error(`Timed out waiting for WaClient connection after ${timeoutMs}ms`))
                }, timeoutMs)
                if (typeof timer.unref === 'function') timer.unref()
            }
            this.once(Events.CONNECTED, onConnected)
        })
    }

    async query(node, timeoutMs) {
        if (!this.sock?.query) {
            throw new Error('Socket is not connected.')
        }
        return this.sock.query(node, timeoutMs)
    }

    async sendNode(node) {
        if (!this.sock?.sendNode) {
            throw new Error('Socket is not connected.')
        }
        return this.sock.sendNode(node)
    }

    async executeUSyncQuery(usyncQuery) {
        if (!this.sock?.executeUSyncQuery) {
            throw new Error('Socket is not connected or executeUSyncQuery is unavailable.')
        }
        return this.sock.executeUSyncQuery(usyncQuery)
    }

    async executeWMexQuery(variables, queryId, dataPath) {
        if (!this.sock?.executeWMexQuery) {
            throw new Error('Socket is not connected or executeWMexQuery is unavailable.')
        }
        return this.sock.executeWMexQuery(variables, queryId, dataPath)
    }

    async uploadPreKeys(count) {
        if (!this.sock?.uploadPreKeys) {
            throw new Error('Socket is not connected.')
        }
        return this.sock.uploadPreKeys(count)
    }

    async uploadPreKeysToServerIfRequired() {
        if (!this.sock?.uploadPreKeysToServerIfRequired) {
            throw new Error('Socket is not connected.')
        }
        return this.sock.uploadPreKeysToServerIfRequired()
    }

    async rotateSignedPreKey() {
        if (!this.sock?.rotateSignedPreKey) {
            throw new Error('Socket is not connected.')
        }
        return this.sock.rotateSignedPreKey()
    }

    async cleanDirtyBits(type, fromTimestamp) {
        if (!this.sock?.cleanDirtyBits) {
            throw new Error('Socket is not connected or cleanDirtyBits is unavailable.')
        }
        return this.sock.cleanDirtyBits(type, fromTimestamp)
    }

    /**
     * Realiza uma chamada de voz ou vídeo WhatsApp (atalho para client.voip.call)
     * @param {string} phoneNumber
     * @param {Object} [options={}]
     */
    async call(phoneNumber, options = {}) {
        return this.voip.call(phoneNumber, options)
    }

    /**
     * Realiza uma chamada de vídeo WhatsApp (atalho para client.voip.callVideo)
     * @param {string} phoneNumber
     * @param {Object} [options={}]
     */
    async callVideo(phoneNumber, options = {}) {
        return this.voip.callVideo(phoneNumber, options)
    }

    /** Atalho para client.voip.acceptCall */
    async acceptCall(callId, from, options = {}) {
        return this.voip.acceptCall(callId, from, options)
    }

    /** Atalho para client.voip.answerCall */
    async answerCall(callId, from, options = {}) {
        return this.voip.answerCall(callId, from, options)
    }

    /** Atalho para client.voip.rejectCall */
    async rejectCall(callId, from, reason = 0) {
        return this.voip.rejectCall(callId, from, reason)
    }

    /** Atalho para client.voip.clearActiveCall */
    clearActiveCall() {
        return this.voip.clearActiveCall()
    }

    /** Atalho para client.voip.createCallLink */
    async createCallLink(type = 'audio', event, timeoutMs) {
        return this.voip.createCallLink(type, event, timeoutMs)
    }

    /**
     * Retorna a chamada VoIP atualmente ativa ou null
     */
    get activeCall() {
        return this.voip.activeCall
    }

    /**
     * Lista os monitores/telas disponíveis no host para compartilhamento de tela (atalho para client.voip.listScreens)
     * @param {boolean} [forceRefresh=false]
     * @returns {Promise<Array>}
     */
    async listScreens(forceRefresh = false) {
        return this.voip.listScreens(forceRefresh)
    }

    /**
     * Solicita código de pareamento de 8 dígitos para o número informado (DDI + DDD + número)
     * @param {string} phoneNumber
     * @returns {Promise<string>}
     */
    async requestPairingCode(phoneNumber) {
        if (!this.sock) {
            throw new Error('Socket is not initialized. Call connect() first.')
        }
        const cleanNumber = String(phoneNumber || '').replace(/\D/g, '')
        if (!cleanNumber) {
            throw new Error('Valid phone number is required to request a pairing code.')
        }
        const code = await this.sock.requestPairingCode(cleanNumber)
        this.emit(Events.PAIRING_CODE, new PairingCodeEvent(code, cleanNumber))
        return code
    }

    /**
     * Retorna snapshot serializável de estado do cliente (ideal para APIs REST / dashboards)
     */
    getStatus() {
        const active = this.activeCall
        return {
            sessionName: this.sessionName,
            state: this.status,
            connected: this.connected,
            isOnline: Boolean(this.isOnline),
            me: this.user || this.sock?.authState?.creds?.me || null,
            qr: this.qrCode?.qr || null,
            qrDataUrl: this.qrCode?.base64 || null,
            activeCall: active ? active.toJSON() : null
        }
    }

    /**
     * Retorna snapshot completo assíncrono (opcionalmente incluindo monitores disponíveis)
     * @param {Object} [options={}]
     * @param {boolean} [options.includeScreens=false]
     * @param {boolean} [options.refreshScreens=false]
     */
    async getFullStatus(options = {}) {
        const status = this.getStatus()
        if (options.includeScreens) {
            try {
                status.screens = await this.listScreens(Boolean(options.refreshScreens))
            } catch {
                status.screens = []
            }
        }
        return status
    }

    /**
     * The authenticated user profile or null
     */
    get user() {
        return this.sock?.user || null
    }

    /**
     * True if currently connected and open
     */
    get isConnected() {
        return this.status === ConnectionStatus.CONNECTED
    }

    /**
     * Alias for isConnected
     */
    get connected() {
        return this.isConnected
    }

    /**
     * Direct access to underlying low-level socket
     */
    get rawSocket() {
        return this.sock
    }
}

exports.WaClient = WaClient
exports.ConnectionStatusChange = ConnectionStatusChange
exports.default = WaClient
