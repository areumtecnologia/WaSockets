"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { JidNormalizer } = require("../Normalizers/JidNormalizer")
const { MessageContext } = require("../Context/MessageContext")
const { Events } = require("../Constants")

/**
 * Cooperative non-blocking engine for processing Baileys messaging-history.set events.
 */
class HistoryEngine {
    /**
     * Normalizes a Date, ISO string, Unix timestamp (seconds or milliseconds), or protobuf Long into epoch ms.
     * Returns null if the input is null/undefined/empty or invalid.
     * @param {Date|number|string|Object|null|undefined} value
     * @returns {number|null}
     */
    static parseTimestampMs(value) {
        if (value === null || value === undefined || value === '') return null
        if (value instanceof Date) {
            const ms = value.getTime()
            return Number.isFinite(ms) ? ms : null
        }
        if (typeof value === 'object' && typeof value.toNumber === 'function') {
            const num = value.toNumber()
            if (!Number.isFinite(num) || num <= 0) return null
            return num > 10000000000 ? num : num * 1000
        }
        if (typeof value === 'number') {
            if (!Number.isFinite(value) || value < 0) return null
            return value > 10000000000 ? value : value * 1000
        }
        if (typeof value === 'string') {
            const trimmed = value.trim()
            if (!trimmed) return null
            if (/^\d+(\.\d+)?$/.test(trimmed)) {
                const num = Number(trimmed)
                if (!Number.isFinite(num) || num < 0) return null
                return num > 10000000000 ? num : num * 1000
            }
            const parsed = Date.parse(trimmed)
            return Number.isFinite(parsed) ? parsed : null
        }
        return null
    }

    /**
     * Resolves a canonical JID (preferring phone-number JID over LID when mapped)
     * @private
     */
    static async _resolveCanonicalJid(client, id, lid, phoneNumber) {
        if (phoneNumber) {
            return JidNormalizer.toJid(phoneNumber)
        }
        if (!id) return ''
        const clean = JidNormalizer.toJid(id)
        if (clean.endsWith('@lid')) {
            if (client.contacts?.lidToPnMap?.has(clean)) {
                return client.contacts.lidToPnMap.get(clean)
            }
            if (client.users?.getPnForLid) {
                try {
                    const pn = await client.users.getPnForLid(clean)
                    if (pn) return JidNormalizer.toJid(pn)
                } catch {}
            }
        }
        return clean
    }

    /**
     * Processes full history synchronization asynchronously without blocking the Event Loop.
     * @param {import('../WaClient').WaClient} client
     * @param {Object} syncData - Raw Baileys messaging-history.set payload
     */
    static async process(client, syncData, sourceSock = null) {
        const isStale = () => Boolean(client?._isDestroyed || (sourceSock && client.sock !== sourceSock))
        if (isStale()) return

        const {
            chats = [],
            contacts = [],
            messages = [],
            isLatest,
            syncType,
            peerDataRequestSessionId,
            progress
        } = syncData || {}

        const myId = client.user?.id ? JidNormalizer.toJid(client.user.id) : null
        const syncMeta = { isLatest, syncType, peerDataRequestSessionId, progress }

        // Handle PUSH_NAME contact-only syncs (syncType === 4) cleanly
        if (syncType === 4) {
            const contactTree = new Map()
            for (const c of contacts) {
                if (!c?.id) continue
                const jid = await this._resolveCanonicalJid(client, c.id, c.lid, c.phoneNumber)
                if (!jid || jid === myId) continue
                const name = c.notify || c.name || c.verifiedName
                const lid = c.id.endsWith('@lid') ? JidNormalizer.toJid(c.id) : (c.lid ? JidNormalizer.toJid(c.lid) : null)
                if (client.contacts && name) {
                    client.contacts.set(jid, { id: jid, lid, name, isBusiness: Boolean(c.verifiedName) })
                }
                const saved = client.contacts?.get(jid) || { id: jid, lid, name: name || JidNormalizer.toPhoneNumber(jid) }
                if (!contactTree.has(jid)) {
                    contactTree.set(jid, { ...saved, messages: [], chats: [] })
                }
            }
            if (isStale()) return
            const pushResult = Array.from(contactTree.values())
            Object.assign(pushResult, syncMeta)
            client.emit(Events.HISTORY_SYNC, pushResult, syncMeta)
            return
        }

        // 1. Ingest contacts into ContactManager cache
        if (client.contacts && Array.isArray(contacts)) {
            for (let i = 0; i < contacts.length; i++) {
                const c = contacts[i]
                if (!c?.id) continue
                const jid = await this._resolveCanonicalJid(client, c.id, c.lid, c.phoneNumber)
                if (!jid || jid === myId) continue
                const lid = c.id.endsWith('@lid') ? JidNormalizer.toJid(c.id) : (c.lid ? JidNormalizer.toJid(c.lid) : null)
                client.contacts.set(jid, {
                    id: jid,
                    lid,
                    name: c.notify || c.name || c.verifiedName,
                    isBusiness: Boolean(c.verifiedName)
                })
                if (i > 0 && i % 200 === 0) {
                    await new Promise(resolve => setImmediate(resolve))
                    if (isStale()) return
                }
            }
        }

        // 2. Prepare structured chats tree
        const chatsTree = new Map()

        for (const chat of chats) {
            if (!chat || !chat.id) continue
            const chatId = await this._resolveCanonicalJid(client, chat.id, chat.lidJid, chat.pnJid)
            if (!chatId || chatId === myId) continue
            const contact = client.contacts?.get(chatId)
            const isGroup = JidNormalizer.isGroup(chatId)
            const isNewsletter = JidNormalizer.isNewsletter(chatId)
            const chatPhone = JidNormalizer.toPhoneNumber(chatId)
            const contactRealName = contact?.name && contact.name !== chatPhone ? contact.name : null
            const rawChatName = chat.name || chat.displayName || null
            const chatLid = contact?.lid || (chat.lidJid ? JidNormalizer.toJid(chat.lidJid) : null) || (chat.id.endsWith('@lid') ? JidNormalizer.toJid(chat.id) : null)
            const chatName = contactRealName || rawChatName || (isGroup ? 'Grupo' : chatPhone)

            if (client.contacts && (rawChatName || chatLid)) {
                client.contacts.set(chatId, {
                    id: chatId,
                    lid: chatLid,
                    name: contactRealName || rawChatName || undefined
                })
            }

            const { messages: _rawMsgs, ...chatMeta } = chat
            const chatNode = {
                ...chatMeta,
                id: chatId,
                lid: chatLid,
                name: chatName,
                type: contact?.type || (isGroup ? 'group' : isNewsletter ? 'newsletter' : 'personal'),
                isGroup,
                isNewsletter,
                messages: []
            }
            chatsTree.set(chatId, chatNode)
        }

        // 3. Group and index valid raw messages by chatId
        const chatMessagesMap = new Map()
        for (let i = 0; i < messages.length; i++) {
            const rawMsg = messages[i]
            if (!rawMsg || !rawMsg.message || rawMsg.message.protocolMessage) continue
            const rawChatId = rawMsg.key?.remoteJid
            if (!rawChatId) continue

            const chatId = await this._resolveCanonicalJid(client, rawChatId, null, null)
            if (!chatId) continue
            if (!chatMessagesMap.has(chatId)) {
                chatMessagesMap.set(chatId, [])
            }
            chatMessagesMap.get(chatId).push(rawMsg)
        }

        // 4. Process messages in non-blocking batches
        const filterStatus = client.historySyncFilterStatus || 'all'
        const lastMessageOnly = Boolean(client.historySyncLastMessageOnly)

        const rawStartMs = this.parseTimestampMs(client.historySyncStartDate)
        const rawEndMs = this.parseTimestampMs(client.historySyncEndDate)
        const maxAgeMs = (typeof client.historySyncMaxAgeMs === 'number' && Number.isFinite(client.historySyncMaxAgeMs) && client.historySyncMaxAgeMs > 0)
            ? client.historySyncMaxAgeMs
            : null
        const rollingStartMs = maxAgeMs !== null ? (Date.now() - maxAgeMs) : null
        const effectiveStartMs = (rawStartMs !== null && rollingStartMs !== null)
            ? Math.max(rawStartMs, rollingStartMs)
            : (rawStartMs ?? rollingStartMs)
        const effectiveEndMs = rawEndMs
        const hasPeriodFilter = effectiveStartMs !== null || effectiveEndMs !== null

        for (const [chatId, msgList] of chatMessagesMap.entries()) {
            let chatNode = chatsTree.get(chatId)
            if (!chatNode) {
                const contact = client.contacts?.get(chatId)
                const isGroup = JidNormalizer.isGroup(chatId)
                const isNewsletter = JidNormalizer.isNewsletter(chatId)
                chatNode = {
                    id: chatId,
                    lid: contact?.lid || null,
                    name: contact?.name || (isGroup ? 'Grupo' : JidNormalizer.toPhoneNumber(chatId)),
                    type: contact?.type || (isGroup ? 'group' : isNewsletter ? 'newsletter' : 'personal'),
                    isGroup,
                    isNewsletter,
                    messages: []
                }
                chatsTree.set(chatId, chatNode)
            }

            // Sort chronologically
            msgList.sort((a, b) => Number(a.messageTimestamp || 0) - Number(b.messageTimestamp || 0))

            // Apply read/unread evaluation
            const unreadCount = Number(chatNode.unreadCount || 0)
            const receivedCount = msgList.filter(m => !m.key?.fromMe).length
            let receivedSeen = 0

            const evaluated = msgList.map(rawMsg => {
                const isFromMe = Boolean(rawMsg.key?.fromMe)
                let isRead = true

                if (!isFromMe) {
                    receivedSeen++
                    if (unreadCount > 0 && receivedSeen > (receivedCount - unreadCount)) {
                        isRead = false
                    }
                } else {
                    isRead = rawMsg.status >= 4 || unreadCount === 0
                }

                return { rawMsg, isRead }
            })

            // Apply filterStatus ('read' | 'unread' | 'all')
            let filtered = evaluated
            if (filterStatus === 'read') {
                filtered = evaluated.filter(item => item.isRead === true)
            } else if (filterStatus === 'unread') {
                filtered = evaluated.filter(item => item.isRead === false)
            }

            // Apply period filter (startDate / endDate / maxAgeMs)
            if (hasPeriodFilter && filtered.length > 0) {
                filtered = filtered.filter(item => {
                    const msgMs = this.parseTimestampMs(item.rawMsg?.messageTimestamp)
                    if (msgMs === null) return false
                    if (effectiveStartMs !== null && msgMs < effectiveStartMs) return false
                    if (effectiveEndMs !== null && msgMs > effectiveEndMs) return false
                    return true
                })
            }

            // Apply lastMessageOnly filter
            if (lastMessageOnly && filtered.length > 0) {
                let target = null
                for (let i = filtered.length - 1; i >= 0; i--) {
                    if (!filtered[i].rawMsg.key?.fromMe) {
                        target = filtered[i]
                        break
                    }
                }
                if (!target) {
                    target = filtered[filtered.length - 1]
                }
                filtered = target ? [target] : []
            }

            // Normalize and store in chunks
            const chunkSize = 50
            for (let i = 0; i < filtered.length; i += chunkSize) {
                const batch = filtered.slice(i, i + chunkSize)
                const normalizedBatch = []

                for (const item of batch) {
                    try {
                        const ctx = new MessageContext(client, item.rawMsg)
                        if (!ctx.fromMe && !ctx.isGroup) {
                            const hasOnlyFallback = !ctx.fromPushName || ctx.fromPushName === ctx.fromNumber || ctx.fromPushName === 'Desconhecido'
                            const chatNodePhone = JidNormalizer.toPhoneNumber(chatNode.id)
                            if (hasOnlyFallback && chatNode.name && chatNode.name !== ctx.fromNumber && chatNode.name !== chatNodePhone) {
                                ctx.fromPushName = chatNode.name
                            }
                        }
                        ctx.isRead = item.isRead
                        ctx.isUnread = !item.isRead
                        chatNode.messages.push(ctx)
                        normalizedBatch.push(ctx)
                    } catch {}
                }

                if (client.store && normalizedBatch.length > 0) {
                    if (typeof client.store.saveMessagesBatch === 'function') {
                        await client.store.saveMessagesBatch(chatId, normalizedBatch)
                    } else if (typeof client.store.saveMessage === 'function') {
                        for (const ctx of normalizedBatch) {
                            await client.store.saveMessage(chatId, ctx)
                        }
                    }
                }

                // Cooperative yield to keep Event Loop responsive
                if (filtered.length > chunkSize) {
                    await new Promise(resolve => setImmediate(resolve))
                    if (isStale()) return
                }
            }
        }

        if (isStale()) return

        // Expose both direct `entry.messages` and nested `entry.chats[0].messages`
        const nestedHistory = Array.from(chatsTree.values()).map(chatNode => ({
            ...chatNode,
            chats: [chatNode]
        }))
        Object.assign(nestedHistory, syncMeta)

        client.emit(Events.HISTORY_SYNC, nestedHistory, syncMeta)
    }
}

exports.HistoryEngine = HistoryEngine
exports.default = HistoryEngine
