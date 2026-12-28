"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { promises: fs } = require("fs")
const { join, dirname, resolve, sep } = require("path")
const { LRUCache } = require("lru-cache")
const { BaseStorageAdapter } = require("./BaseStorageAdapter")

/**
 * High-performance file-based JSON storage adapter with in-memory write-through
 * LRU cache and debounced atomic disk flushes (eliminates O(N^2) I/O during history sync).
 */
class FileStorageAdapter extends BaseStorageAdapter {
    /**
     * @param {Object} [options={}]
     * @param {string} [options.basePath='./data/message_store']
     * @param {number} [options.maxMessagesPerChat=500]
     * @param {number} [options.maxCachedChats=200]
     * @param {number} [options.flushDelayMs=250]
     */
    constructor(options = {}) {
        super()
        this.basePath = options.basePath || options.storePath || './data/message_store'
        this.maxMessagesPerChat = options.maxMessagesPerChat || 500
        this.flushDelayMs = options.flushDelayMs !== undefined ? Number(options.flushDelayMs) : 250
        this._chatCache = new LRUCache({ max: options.maxCachedChats || 200 })
        this._dirtyChats = new Set()
        this._flushTimers = new Map()
        this._writeLocks = new Map()
    }

    _getFilePath(chatId) {
        const sanitized = String(chatId || 'unknown')
            .replace(/\0/g, '')
            .replace(/\.\./g, '__')
            .replace(/[^a-zA-Z0-9@._-]/g, '_')
            .replace(/^\.+/, '_') || 'unknown'
        const resolvedBase = resolve(this.basePath)
        const targetPath = resolve(resolvedBase, `${sanitized}.json`)
        if (!targetPath.startsWith(resolvedBase + sep)) {
            throw new Error(`Unsafe chat storage path detected: ${chatId}`)
        }
        return targetPath
    }

    /**
     * Produces a circular-reference-free serializable snapshot preserving `raw`
     * so `getMessage(key)` and poll decryption work across restarts.
     * @private
     */
    _serializeMessage(message) {
        if (!message || typeof message !== 'object') return message
        if (typeof message.toJSON === 'function') {
            const base = message.toJSON()
            if (message.raw && !base.raw) {
                base.raw = message.raw
            }
            return base
        }
        return message
    }

    async _readChatFile(chatId) {
        const cached = this._chatCache.get(chatId)
        if (cached) return cached

        try {
            const filePath = this._getFilePath(chatId)
            const content = await fs.readFile(filePath, 'utf-8')
            const parsed = JSON.parse(content)
            const list = Array.isArray(parsed) ? parsed : []
            this._chatCache.set(chatId, list)
            return list
        } catch (err) {
            const empty = []
            this._chatCache.set(chatId, empty)
            return empty
        }
    }

    async _writeChatFile(chatId, messages) {
        const filePath = this._getFilePath(chatId)
        await fs.mkdir(dirname(filePath), { recursive: true })
        const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
        await fs.writeFile(tmpPath, JSON.stringify(messages), 'utf-8')
        await fs.rename(tmpPath, filePath)
    }

    _scheduleFlush(chatId) {
        this._dirtyChats.add(chatId)

        if (this.flushDelayMs <= 0) {
            return this._flushChat(chatId)
        }

        if (this._flushTimers.has(chatId)) {
            return Promise.resolve()
        }

        const timer = setTimeout(() => {
            this._flushTimers.delete(chatId)
            this._flushChat(chatId).catch(() => {})
        }, this.flushDelayMs)

        if (typeof timer.unref === 'function') {
            timer.unref()
        }
        this._flushTimers.set(chatId, timer)
        return Promise.resolve()
    }

    _flushChat(chatId) {
        const prevLock = this._writeLocks.get(chatId) || Promise.resolve()
        const nextLock = prevLock.then(async () => {
            if (!this._dirtyChats.has(chatId)) return
            this._dirtyChats.delete(chatId)
            const messages = this._chatCache.get(chatId)
            if (!messages) return
            await this._writeChatFile(chatId, messages)
        }).catch(() => {})

        this._writeLocks.set(chatId, nextLock)
        return nextLock
    }

    /**
     * Flushes all pending dirty chats to disk immediately.
     */
    async flush() {
        for (const [chatId, timer] of this._flushTimers.entries()) {
            clearTimeout(timer)
            this._flushTimers.delete(chatId)
            this._dirtyChats.add(chatId)
        }
        const pending = Array.from(this._dirtyChats).map((chatId) => this._flushChat(chatId))
        await Promise.all(pending)
    }

    async saveMessage(chatId, message) {
        if (!chatId || !message) return
        const msgId = message.id || message.key?.id
        if (!msgId) return

        const messages = await this._readChatFile(chatId)
        const serialized = this._serializeMessage(message)
        const idx = messages.findIndex(m => (m.id || m.key?.id) === msgId)
        if (idx !== -1) {
            messages[idx] = serialized
        } else {
            messages.push(serialized)
            if (messages.length > this.maxMessagesPerChat) {
                messages.splice(0, messages.length - this.maxMessagesPerChat)
            }
        }
        this._chatCache.set(chatId, messages)
        return this._scheduleFlush(chatId)
    }

    async saveMessagesBatch(chatId, messageList) {
        if (!chatId || !Array.isArray(messageList) || messageList.length === 0) return
        const messages = await this._readChatFile(chatId)
        const indexById = new Map()
        for (let i = 0; i < messages.length; i++) {
            const id = messages[i]?.id || messages[i]?.key?.id
            if (id) indexById.set(id, i)
        }

        for (const message of messageList) {
            if (!message) continue
            const msgId = message.id || message.key?.id
            if (!msgId) continue
            const serialized = this._serializeMessage(message)
            const existingIdx = indexById.get(msgId)
            if (existingIdx !== undefined) {
                messages[existingIdx] = serialized
            } else {
                indexById.set(msgId, messages.length)
                messages.push(serialized)
            }
        }

        if (messages.length > this.maxMessagesPerChat) {
            messages.splice(0, messages.length - this.maxMessagesPerChat)
        }
        this._chatCache.set(chatId, messages)
        return this._scheduleFlush(chatId)
    }

    async getMessage(chatId, messageId) {
        if (!chatId || !messageId) return null
        const messages = await this._readChatFile(chatId)
        return messages.find(m => (m.id || m.key?.id) === messageId) || null
    }

    async getMessages(chatId, options = {}) {
        if (!chatId) return []
        const limit = options.limit || 50
        const messages = await this._readChatFile(chatId)
        return messages.slice(-limit)
    }

    async deleteMessage(chatId, messageId) {
        if (!chatId || !messageId) return
        const messages = await this._readChatFile(chatId)
        const filtered = messages.filter(m => (m.id || m.key?.id) !== messageId)
        this._chatCache.set(chatId, filtered)
        return this._scheduleFlush(chatId)
    }

    async clear(chatId) {
        if (chatId) {
            const timer = this._flushTimers.get(chatId)
            if (timer) {
                clearTimeout(timer)
                this._flushTimers.delete(chatId)
            }
            this._dirtyChats.delete(chatId)
            this._chatCache.delete(chatId)
            try {
                await fs.unlink(this._getFilePath(chatId))
            } catch {}
        } else {
            for (const timer of this._flushTimers.values()) {
                clearTimeout(timer)
            }
            this._flushTimers.clear()
            this._dirtyChats.clear()
            this._chatCache.clear()
            await Promise.all(Array.from(this._writeLocks.values())).catch(() => {})
            this._writeLocks.clear()
            try {
                await fs.rm(this.basePath, { recursive: true, force: true })
            } catch {}
        }
    }
}

exports.FileStorageAdapter = FileStorageAdapter
exports.default = FileStorageAdapter
