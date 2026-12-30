"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

/**
 * Event emitted when connection status transitions between states
 */
class ConnectionStatusChange {
    constructor(current, previous) {
        this.current = current
        this.previous = previous
    }

    toString() {
        return JSON.stringify({ current: this.current, previous: this.previous })
    }

    toJSON() {
        return { current: this.current, previous: this.previous }
    }

    [Symbol.toPrimitive]() {
        return this.toString()
    }
}

/**
 * Event emitted when a QR code is generated for authentication
 */
class QrCodeEvent {
    constructor(qr, attempts = 1) {
        this.qr = qr || ''
        this.attempts = attempts
        this._base64 = null
    }

    /**
     * Resolves Base64 Data URL if 'qrcode' package is available
     * @returns {Promise<string|null>}
     */
    async toDataURL() {
        if (!this._base64) {
            try {
                let QRCode
                try {
                    QRCode = require('qrcode')
                } catch {
                    const { createRequire } = require('module')
                    const path = require('path')
                    const cwdReq = createRequire(path.join(process.cwd(), 'package.json'))
                    QRCode = cwdReq('qrcode')
                }
                this._base64 = await QRCode.toDataURL(this.qr)
            } catch {
                return null
            }
        }
        return this._base64
    }

    get base64() {
        return this._base64
    }

    set base64(val) {
        this._base64 = val
    }

    toString() {
        return this.qr
    }

    toJSON() {
        return {
            qr: this.qr,
            attempts: this.attempts,
            base64: this._base64
        }
    }

    [Symbol.toPrimitive]() {
        return this.qr
    }
}

/**
 * Event emitted when a 8-digit pairing code is received
 */
class PairingCodeEvent {
    constructor(code) {
        this.code = code || ''
    }

    toString() {
        return this.code
    }

    toJSON() {
        return { code: this.code }
    }

    [Symbol.toPrimitive]() {
        return this.code
    }
}

/**
 * Event emitted when client successfully authenticates and opens connection
 */
class ConnectedEvent {
    constructor(user, extra = {}) {
        this.user = user || {}
        this.environment = extra.environment || null
        this.groups = extra.groups || []
        this.newsletters = extra.newsletters || []
        this.type = extra.type || 'personal'
        this.picture = extra.picture || null
        this.slogan = extra.slogan || null
    }

    get name() {
        return this.user?.name || this.user?.notify || 'WhatsApp User'
    }

    get id() {
        const rawId = this.user?.id || ''
        return typeof rawId === 'string' ? rawId.replace(/:.*?@/, '@') : ''
    }

    get lid() {
        const rawLid = this.user?.lid || ''
        return typeof rawLid === 'string' && rawLid ? rawLid.replace(/:.*?@/, '@') : null
    }

    toString() {
        return `[Connected: ${this.name} (${this.id})]`
    }

    toJSON() {
        return {
            id: this.id,
            lid: this.lid,
            name: this.name,
            user: this.user
        }
    }

    [Symbol.toPrimitive]() {
        return this.toString()
    }
}

/**
 * Event emitted when connection drops or closes
 */
class DisconnectedEvent {
    constructor(options = {}) {
        this.error = options.error || null
        this.details = options.details ?? options.error ?? null
        this.statusCode = options.statusCode ?? options.error?.output?.statusCode ?? options.error?.statusCode ?? null
        this.statusType = options.statusType || 'unknown'
        this.willReconnect = Boolean(options.willReconnect)
        this.attempt = options.attempt || 0
        this.delayMs = options.delayMs || 0
        this.reason = options.reason || options.error?.message || 'Connection closed'
    }

    toString() {
        const reconnectInfo = this.willReconnect
            ? `Reconnecting attempt ${this.attempt} in ${this.delayMs}ms`
            : 'No reconnect'
        return `[Disconnected: ${this.reason} (${reconnectInfo})]`
    }

    toJSON() {
        return {
            statusCode: this.statusCode,
            statusType: this.statusType,
            error: this.error ? { message: this.error.message, stack: this.error.stack } : null,
            willReconnect: this.willReconnect,
            attempt: this.attempt,
            delayMs: this.delayMs,
            reason: this.reason
        }
    }

    [Symbol.toPrimitive]() {
        return this.toString()
    }
}

/**
 * Event emitted when device session is permanently logged out
 */
class LoggedOutEvent {
    constructor(error) {
        this.error = error || null
    }

    toString() {
        return '[LoggedOut: Session logged out on WhatsApp device]'
    }

    toJSON() {
        return { error: this.error ? { message: this.error.message } : null }
    }

    [Symbol.toPrimitive]() {
        return this.toString()
    }
}

/**
 * Event emitted when one or more messages are deleted/revoked
 */
class MessageDeleteEvent {
    constructor(keys) {
        this.keys = Array.isArray(keys) ? keys : [keys].filter(Boolean)
    }

    get ids() {
        return this.keys.map(k => k?.id || k).filter(Boolean)
    }

    toString() {
        return `[MessageDelete: ${this.ids.join(', ')}]`
    }

    toJSON() {
        return { keys: this.keys }
    }

    [Symbol.toPrimitive]() {
        return this.toString()
    }
}

/**
 * Event emitted when participants in a group are added, removed, promoted or demoted
 */
class GroupParticipantsUpdateEvent {
    constructor(update = {}) {
        this.id = update.id || ''
        this.participants = update.participants || []
        this.action = update.action || 'update'
    }

    toString() {
        return `[GroupParticipantsUpdate ${this.action}: ${this.participants.join(', ')} in ${this.id}]`
    }

    toJSON() {
        return { id: this.id, participants: this.participants, action: this.action }
    }

    [Symbol.toPrimitive]() {
        return this.toString()
    }
}

/**
 * Event emitted on contact or group presence status updates
 */
class PresenceUpdateEvent {
    constructor(presence = {}) {
        this.id = presence.id || ''
        this.presences = presence.presences || {}
    }

    toString() {
        const keys = Object.keys(this.presences)
        const summary = keys.length
            ? keys.map(k => `${k}:${this.presences[k]?.lastKnownPresence || 'active'}`).join(', ')
            : 'active'
        return `[PresenceUpdate ${this.id}: ${summary}]`
    }

    toJSON() {
        return { id: this.id, presences: this.presences }
    }

    [Symbol.toPrimitive]() {
        return this.toString()
    }
}

/**
 * Event emitted when reactions are updated on messages.
 * Extends Array for direct iteration and Array.isArray() compatibility.
 */
class MessageReactionEvent extends Array {
    constructor(reactions = []) {
        const items = Array.isArray(reactions) ? reactions : [reactions].filter(Boolean)
        super(...items)
    }

    static get [Symbol.species]() {
        return Array
    }

    get reactions() {
        return Array.from(this)
    }

    get first() {
        return this[0] || null
    }

    get emoji() {
        return this.first?.reaction?.text || this.first?.text || ''
    }

    get targetKey() {
        return this.first?.key || null
    }

    toString() {
        return `[MessageReaction: ${this.emoji} on ${this.targetKey?.id || 'unknown'}]`
    }

    toJSON() {
        return Array.from(this)
    }

    [Symbol.toPrimitive]() {
        return this.toString()
    }
}

/**
 * Event emitted when group metadata is updated.
 * Extends Array for direct iteration and Array.isArray() compatibility.
 */
class GroupUpdateEvent extends Array {
    constructor(updates = []) {
        const items = Array.isArray(updates) ? updates : [updates].filter(Boolean)
        super(...items)
    }

    static get [Symbol.species]() {
        return Array
    }

    get updates() {
        return Array.from(this)
    }

    get first() {
        return this[0] || null
    }

    get id() {
        return this.first?.id || ''
    }

    toString() {
        return `[GroupUpdate: ${this.length} updates]`
    }

    toJSON() {
        return Array.from(this)
    }

    [Symbol.toPrimitive]() {
        return this.toString()
    }
}

/**
 * Event emitted when chats are updated.
 * Extends Array for direct iteration and Array.isArray() compatibility.
 */
class ChatUpdateEvent extends Array {
    constructor(chats = []) {
        const items = Array.isArray(chats) ? chats : [chats].filter(Boolean)
        super(...items)
    }

    static get [Symbol.species]() {
        return Array
    }

    get chats() {
        return Array.from(this)
    }

    toString() {
        return `[ChatUpdate: ${this.length} chats]`
    }

    toJSON() {
        return Array.from(this)
    }

    [Symbol.toPrimitive]() {
        return this.toString()
    }
}

/**
 * Event emitted when chats are deleted.
 * Extends Array for direct iteration and Array.isArray() compatibility.
 */
class ChatDeleteEvent extends Array {
    constructor(chatIds = []) {
        const items = Array.isArray(chatIds) ? chatIds : [chatIds].filter(Boolean)
        super(...items)
    }

    static get [Symbol.species]() {
        return Array
    }

    get chatIds() {
        return Array.from(this)
    }

    toString() {
        return `[ChatDelete: ${this.join(', ')}]`
    }

    toJSON() {
        return Array.from(this)
    }

    [Symbol.toPrimitive]() {
        return this.toString()
    }
}

exports.ConnectionStatusChange = ConnectionStatusChange
exports.QrCodeEvent = QrCodeEvent
exports.PairingCodeEvent = PairingCodeEvent
exports.ConnectedEvent = ConnectedEvent
exports.DisconnectedEvent = DisconnectedEvent
exports.LoggedOutEvent = LoggedOutEvent
exports.MessageDeleteEvent = MessageDeleteEvent
exports.GroupParticipantsUpdateEvent = GroupParticipantsUpdateEvent
exports.PresenceUpdateEvent = PresenceUpdateEvent
exports.MessageReactionEvent = MessageReactionEvent
exports.GroupUpdateEvent = GroupUpdateEvent
exports.ChatUpdateEvent = ChatUpdateEvent
exports.ChatDeleteEvent = ChatDeleteEvent
