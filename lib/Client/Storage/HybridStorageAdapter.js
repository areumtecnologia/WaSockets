"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { promises: fs } = require("fs")
const { join, dirname } = require("path")
const { BaseStorageAdapter } = require("./BaseStorageAdapter")
const { MemoryStorageAdapter } = require("./MemoryStorageAdapter")
const { BufferJSON } = require("../../Utils/generics")

const POLL_OR_EVENT_KEYS = [
    "pollCreationMessage",
    "pollCreationMessageV2",
    "pollCreationMessageV3",
    "pollCreationMessageV4",
    "pollCreationMessageV5",
    "eventMessage"
]

/**
 * Unwraps nested wrapper envelopes (ephemeral, viewOnce, edited, etc.) to inspect inner content.
 */
function unwrapMessageContent(msg) {
    let cur = msg
    for (let depth = 0; depth < 6 && cur && typeof cur === "object"; depth++) {
        if (cur.ephemeralMessage?.message) cur = cur.ephemeralMessage.message
        else if (cur.viewOnceMessage?.message) cur = cur.viewOnceMessage.message
        else if (cur.viewOnceMessageV2?.message) cur = cur.viewOnceMessageV2.message
        else if (cur.viewOnceMessageV2Extension?.message) cur = cur.viewOnceMessageV2Extension.message
        else if (cur.documentWithCaptionMessage?.message) cur = cur.documentWithCaptionMessage.message
        else if (cur.editedMessage?.message) cur = cur.editedMessage.message
        else break
    }
    return cur
}

/**
 * Checks whether a message carries decryption-critical material (poll/event messageSecret)
 * or is a recent outbound message needed for Signal Protocol retry receipts.
 * @returns {'secret' | 'retry' | null}
 */
function classifyForDisk(message, persistOutboundRetries = true) {
    if (!message || typeof message !== "object") return null
    const raw = message.raw || message
    const content = raw.message || message.message
    if (!content || typeof content !== "object") return null

    const inner = unwrapMessageContent(content)
    if (content.messageContextInfo?.messageSecret || inner?.messageContextInfo?.messageSecret) {
        return "secret"
    }
    for (const k of POLL_OR_EVENT_KEYS) {
        if (content[k] || inner?.[k]) {
            return "secret"
        }
    }

    const fromMe = Boolean(raw.key?.fromMe ?? message.fromMe ?? message.isFromMe)
    if (persistOutboundRetries && fromMe) {
        return "retry"
    }
    return null
}

/**
 * Hybrid ("smart") storage adapter:
 * - Fast in-memory LRU cache for all recent messages (zero disk blocking during history sync).
 * - Selective, compact atomic JSON persistence on disk ONLY for decryption-critical messages
 *   (polls, events, messages with messageSecret, and recent outbound messages for Signal retries).
 */
class HybridStorageAdapter extends BaseStorageAdapter {
    /**
     * @param {Object} [options={}]
     * @param {string} [options.basePath='data/sessions/default'] - Directory where crypto_store.json is saved
     * @param {string} [options.fileName='crypto_store.json'] - File name for selective disk store
     * @param {number} [options.maxMessages=20000] - Maximum messages in RAM LRU
     * @param {number} [options.ttl=604800000] - RAM LRU TTL (default 7 days)
     * @param {number} [options.secretTtlMs=2592000000] - Disk retention for polls/events/messageSecret (default 30 days)
     * @param {number} [options.retryTtlMs=86400000] - Disk retention for outbound retry messages (default 24 hours)
     * @param {number} [options.maxSecrets=2000] - Maximum secret entries kept on disk
     * @param {number} [options.maxRetries=500] - Maximum outbound retry entries kept on disk
     * @param {boolean} [options.persistOutboundRetries=true] - Whether to persist recent outbound messages for Signal retries
     * @param {number} [options.flushDelayMs=250] - Debounce delay for atomic disk writes
     */
    constructor(options = {}) {
        super()
        this.basePath = options.basePath || options.storePath || "data/sessions/default"
        this.filePath = join(this.basePath, options.fileName || "crypto_store.json")
        this.secretTtlMs = options.secretTtlMs ?? (1000 * 60 * 60 * 24 * 30) // 30 days
        this.retryTtlMs = options.retryTtlMs ?? (1000 * 60 * 60 * 24) // 24 hours
        this.maxSecrets = options.maxSecrets ?? 2000
        this.maxRetries = options.maxRetries ?? 500
        this.persistOutboundRetries = options.persistOutboundRetries !== false
        this.flushDelayMs = options.flushDelayMs !== undefined ? Number(options.flushDelayMs) : 250

        this.memory = new MemoryStorageAdapter({
            maxMessages: options.maxMessages || 20000,
            ttl: options.ttl || (1000 * 60 * 60 * 24 * 7)
        })

        // Disk-backed map keyed by `${chatId}:${messageId}` and secondary index by `messageId`
        this._diskEntries = new Map()
        this._diskById = new Map()
        this._loaded = false
        this._loadPromise = null
        this._dirty = false
        this._flushTimer = null
        this._writeLock = Promise.resolve()
    }

    _makeKey(chatId, messageId) {
        return `${chatId}:${messageId}`
    }

    _extractCompactRecord(chatId, message, kind) {
        const raw = message.raw || message
        const key = raw.key || { remoteJid: chatId, id: message.id, fromMe: Boolean(message.fromMe ?? message.isFromMe) }
        const msgId = key.id || message.id
        const msgContent = raw.message || message.message
        const now = Date.now()
        const ttl = kind === "secret" ? this.secretTtlMs : this.retryTtlMs

        return {
            chatId,
            id: msgId,
            kind,
            savedAt: now,
            expiresAt: now + ttl,
            raw: {
                key,
                message: msgContent,
                messageTimestamp: raw.messageTimestamp ?? message.timestamp,
                pushName: raw.pushName
            }
        }
    }

    async _ensureLoaded() {
        if (this._loaded) return
        if (this._loadPromise) return this._loadPromise

        this._loadPromise = (async () => {
            try {
                const rawJson = await fs.readFile(this.filePath, "utf8")
                const parsed = JSON.parse(rawJson, BufferJSON.reviver)
                const entries = Array.isArray(parsed?.entries) ? parsed.entries : []
                const now = Date.now()
                let pruned = false

                for (const entry of entries) {
                    if (!entry?.id || !entry?.raw?.message) continue
                    if (entry.expiresAt && entry.expiresAt <= now) {
                        pruned = true
                        continue
                    }
                    const k = this._makeKey(entry.chatId || entry.raw.key?.remoteJid || "", entry.id)
                    this._diskEntries.set(k, entry)
                    this._diskById.set(entry.id, k)
                }

                if (pruned) {
                    this._dirty = true
                    this._scheduleFlush()
                }
            } catch {
                // File does not exist yet or unreadable — start clean
            } finally {
                this._loaded = true
                this._loadPromise = null
            }
        })()

        return this._loadPromise
    }

    _pruneDiskMap() {
        const now = Date.now()
        const secrets = []
        const retries = []

        for (const [k, entry] of this._diskEntries.entries()) {
            if (entry.expiresAt && entry.expiresAt <= now) {
                this._diskEntries.delete(k)
                if (this._diskById.get(entry.id) === k) this._diskById.delete(entry.id)
                continue
            }
            if (entry.kind === "secret") secrets.push([k, entry])
            else retries.push([k, entry])
        }

        if (secrets.length > this.maxSecrets) {
            secrets.sort((a, b) => (a[1].savedAt || 0) - (b[1].savedAt || 0))
            const drop = secrets.length - this.maxSecrets
            for (let i = 0; i < drop; i++) {
                const [k, entry] = secrets[i]
                this._diskEntries.delete(k)
                if (this._diskById.get(entry.id) === k) this._diskById.delete(entry.id)
            }
        }

        if (retries.length > this.maxRetries) {
            retries.sort((a, b) => (a[1].savedAt || 0) - (b[1].savedAt || 0))
            const drop = retries.length - this.maxRetries
            for (let i = 0; i < drop; i++) {
                const [k, entry] = retries[i]
                this._diskEntries.delete(k)
                if (this._diskById.get(entry.id) === k) this._diskById.delete(entry.id)
            }
        }
    }

    _scheduleFlush() {
        if (this._flushTimer) return
        if (this.flushDelayMs <= 0) {
            this.flush().catch(() => {})
            return
        }
        this._flushTimer = setTimeout(() => {
            this._flushTimer = null
            this.flush().catch(() => {})
        }, this.flushDelayMs)
        this._flushTimer.unref?.()
    }

    async flush() {
        if (this._flushTimer) {
            clearTimeout(this._flushTimer)
            this._flushTimer = null
        }
        if (!this._dirty) return
        this._dirty = false

        const runWrite = async () => {
            this._pruneDiskMap()
            const payload = {
                version: 1,
                updatedAt: Date.now(),
                entries: Array.from(this._diskEntries.values())
            }
            await fs.mkdir(dirname(this.filePath), { recursive: true })
            const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`
            await fs.writeFile(tmpPath, JSON.stringify(payload, BufferJSON.replacer), "utf8")
            await fs.rename(tmpPath, this.filePath)
        }

        this._writeLock = this._writeLock.then(runWrite, runWrite)
        return this._writeLock
    }

    async saveMessage(chatId, message) {
        if (!chatId || !message) return
        await this.memory.saveMessage(chatId, message)

        const kind = classifyForDisk(message, this.persistOutboundRetries)
        if (!kind) return

        await this._ensureLoaded()
        const record = this._extractCompactRecord(chatId, message, kind)
        if (!record.id) return

        const k = this._makeKey(chatId, record.id)
        this._diskEntries.set(k, record)
        this._diskById.set(record.id, k)
        this._dirty = true
        this._scheduleFlush()
    }

    async saveMessagesBatch(chatId, messages) {
        if (!chatId || !Array.isArray(messages) || messages.length === 0) return

        let anyDisk = false
        for (const msg of messages) {
            if (!msg) continue
            await this.memory.saveMessage(chatId, msg)
            const kind = classifyForDisk(msg, this.persistOutboundRetries)
            if (kind) {
                if (!this._loaded) await this._ensureLoaded()
                const record = this._extractCompactRecord(chatId, msg, kind)
                if (record.id) {
                    const k = this._makeKey(chatId, record.id)
                    this._diskEntries.set(k, record)
                    this._diskById.set(record.id, k)
                    anyDisk = true
                }
            }
        }

        if (anyDisk) {
            this._dirty = true
            this._scheduleFlush()
        }
    }

    async getMessage(chatId, messageId) {
        if (!messageId) return null
        const inMem = await this.memory.getMessage(chatId, messageId)
        if (inMem) return inMem

        await this._ensureLoaded()
        let entry = chatId ? this._diskEntries.get(this._makeKey(chatId, messageId)) : null
        if (!entry) {
            const indexedKey = this._diskById.get(messageId)
            if (indexedKey) entry = this._diskEntries.get(indexedKey) || null
        }
        if (!entry) return null
        if (entry.expiresAt && entry.expiresAt <= Date.now()) {
            return null
        }
        return entry
    }

    async getMessages(chatId, options = {}) {
        return this.memory.getMessages(chatId, options)
    }

    async deleteMessage(chatId, messageId) {
        await this.memory.deleteMessage(chatId, messageId)
        await this._ensureLoaded()
        const k = this._makeKey(chatId, messageId)
        if (this._diskEntries.delete(k)) {
            if (this._diskById.get(messageId) === k) this._diskById.delete(messageId)
            this._dirty = true
            this._scheduleFlush()
        }
    }

    async clear(chatId) {
        await this.memory.clear(chatId)
        await this._ensureLoaded()
        if (chatId) {
            const prefix = `${chatId}:`
            let removed = false
            for (const [k, entry] of this._diskEntries.entries()) {
                if (k.startsWith(prefix)) {
                    this._diskEntries.delete(k)
                    if (this._diskById.get(entry.id) === k) this._diskById.delete(entry.id)
                    removed = true
                }
            }
            if (removed) {
                this._dirty = true
                this._scheduleFlush()
            }
        } else {
            if (this._flushTimer) {
                clearTimeout(this._flushTimer)
                this._flushTimer = null
            }
            this._dirty = false
            this._diskEntries.clear()
            this._diskById.clear()
            await this._writeLock.catch(() => {})
            try {
                await fs.rm(this.filePath, { force: true })
            } catch {}
        }
    }

    getDiskStats() {
        let secretsCount = 0
        let retriesCount = 0
        for (const entry of this._diskEntries.values()) {
            if (entry.kind === "secret") secretsCount++
            else retriesCount++
        }
        return {
            secretsCount,
            retriesCount,
            totalDiskEntries: this._diskEntries.size,
            filePath: this.filePath
        }
    }
}

exports.HybridStorageAdapter = HybridStorageAdapter
exports.default = HybridStorageAdapter
