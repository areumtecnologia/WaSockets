"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { Events } = require("../Constants")
const { MessageContext } = require("../Context/MessageContext")
const { CallContext } = require("../Context/CallContext")
const {
    MessageDeleteEvent,
    GroupParticipantsUpdateEvent,
    PresenceUpdateEvent,
    MessageReactionEvent,
    GroupUpdateEvent,
    ChatUpdateEvent,
    ChatDeleteEvent
} = require("../Events/ConnectionEvents")
const { HistoryEngine } = require("../Modules/HistoryEngine")

class EventNormalizer {
    /**
     * Binds low-level socket events and maps them to semantic WaClient events
     * @param {import('../WaClient').WaClient} client
     */
    static bindSocketEvents(client) {
        const sock = client.sock
        if (!sock || !sock.ev) return

        // 1. Message reception and outgoing events
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (!Array.isArray(messages)) return

            for (const rawMsg of messages) {
                // Ignore completely empty messages without stub
                if (!rawMsg.message && !rawMsg.messageStubType) continue

                // 1.1 Handle protocol revoke messages explicitly (delete for everyone)
                const isRevoke = rawMsg.message?.protocolMessage?.type === 0
                if (isRevoke) {
                    client.emit(Events.MESSAGE_DELETE, new MessageDeleteEvent([rawMsg.message.protocolMessage.key || rawMsg.key]))
                    continue
                }

                // 1.2 Handle protocol notifications and stub updates
                if (!rawMsg.message || rawMsg.message.protocolMessage) {
                    client.emit(Events.NOTIFICATION, rawMsg)
                    continue
                }

                // 1.3 Handle status and broadcast messages
                if (rawMsg.broadcast || rawMsg.key?.remoteJid === 'status@broadcast') {
                    client.emit(Events.BROADCAST_MESSAGE, rawMsg)
                    continue
                }

                // Passively update sender contact in cache
                if (client.contacts && rawMsg.key?.remoteJid && rawMsg.pushName) {
                    client.contacts.set(rawMsg.key.remoteJid, {
                        id: rawMsg.key.remoteJid,
                        lid: rawMsg.key.remoteJidAlt || null,
                        name: rawMsg.pushName
                    })
                }

                const ctx = new MessageContext(client, rawMsg)

                // Auto-decrypt incoming/outgoing poll vote when original poll exists in store
                if (ctx.pollUpdate && typeof ctx.getPollVote === 'function') {
                    try {
                        const decryptedVote = await ctx.getPollVote()
                        if (decryptedVote) {
                            ctx.pollUpdate.selectedOptions = decryptedVote.selectedOptionNames?.length
                                ? decryptedVote.selectedOptionNames
                                : decryptedVote.selectedOptions
                            ctx.pollUpdate.selectedOptionNames = decryptedVote.selectedOptionNames || []
                            ctx.pollUpdate.pollName = decryptedVote.pollName || null
                            ctx.pollUpdate.success = Boolean(ctx.pollUpdate.selectedOptions?.length)
                        }
                    } catch {}
                }

                // Persist message in store
                if (client.store?.saveMessage) {
                    client.store.saveMessage(ctx.chatId, ctx).catch(() => {})
                }

                if (ctx.isFromMe) {
                    client.emit(Events.MESSAGE_SENT, ctx, rawMsg)
                } else {
                    client.emit(Events.MESSAGE_RECEIVED, ctx, rawMsg)
                }

                // If message is an edit, also notify on MESSAGE_UPDATE
                if (ctx.isEdited) {
                    client.emit(Events.MESSAGE_UPDATE, [{
                        key: ctx.raw.key,
                        update: { message: ctx.raw.message },
                        ctx
                    }])
                }
            }
        })

        // 2. Message reactions (dedicated event)
        sock.ev.on('messages.reaction', (reactions) => {
            client.emit(Events.MESSAGE_REACTION, new MessageReactionEvent(reactions))
        })

        // 3. Message updates (reactions, poll updates, edits, delivery/read receipts, event responses)
        sock.ev.on('messages.update', async (updates) => {
            if (Array.isArray(updates)) {
                for (const item of updates) {
                    if (item?.update?.eventResponses && Array.isArray(item.update.eventResponses)) {
                        for (const r of item.update.eventResponses) {
                            const resp = r.response || {}
                            const statusCode = typeof resp.response === 'number' ? resp.response : 1
                            const statusMap = { 0: 'UNKNOWN', 1: 'GOING', 2: 'NOT_GOING', 3: 'MAYBE' }
                            const labelMap = { 0: 'Desconhecido', 1: 'Confirmado (Vou)', 2: 'Recusado (Não vou)', 3: 'Talvez' }
                            const status = statusMap[statusCode] || 'UNKNOWN'

                            const senderJid = r.eventResponseMessageKey?.participant || r.eventResponseMessageKey?.remoteJid || ''
                            const senderNumber = senderJid ? senderJid.replace(/@.*$/, '') : ''
                            const contact = client.contacts?.get ? await client.contacts.get(senderJid) : null

                            const rsvpEvent = {
                                eventMessageId: item.key?.id,
                                eventCreationMessageKey: item.key,
                                chatId: item.key?.remoteJid?.replace(/:.*?@/, '@') || '',
                                sender: senderJid,
                                senderNumber,
                                senderName: contact?.name || contact?.pushName || senderNumber,
                                status,
                                statusCode,
                                statusLabel: labelMap[statusCode] || 'Desconhecido',
                                isAttending: statusCode === 1,
                                extraGuests: resp.extraGuestCount || 0,
                                timestampMs: Number(r.senderTimestampMs || resp.timestampMs || Date.now()),
                                timestamp: new Date(Number(r.senderTimestampMs || resp.timestampMs || Date.now())),
                                raw: r
                            }

                            client.emit(Events.EVENT_RESPONSE, rsvpEvent)
                        }
                    }
                }
            }
            client.emit(Events.MESSAGE_UPDATE, updates)
        })

        // 4. Message deletion (revoke), receipts & media updates
        sock.ev.on('messages.delete', (item) => {
            client.emit(Events.MESSAGE_DELETE, new MessageDeleteEvent(item?.keys || item))
        })
        sock.ev.on('message-receipt.update', (updates) => {
            client.emit(Events.MESSAGE_RECEIPT_UPDATE, updates)
        })
        sock.ev.on('messages.media-update', (updates) => {
            client.emit(Events.MESSAGE_MEDIA_UPDATE, updates)
        })

        // 5. Presence updates (typing, online, offline)
        sock.ev.on('presence.update', (presence) => {
            client.emit(Events.PRESENCE_UPDATE, new PresenceUpdateEvent(presence))
        })

        // 6. Contacts (upsert & updates)
        sock.ev.on('contacts.upsert', (contacts) => {
            if (client.contacts && Array.isArray(contacts)) {
                for (const c of contacts) {
                    if (c && c.id) {
                        client.contacts.set(c.id, {
                            id: c.id,
                            lid: c.lid || null,
                            name: c.notify || c.name || c.verifiedName,
                            isBusiness: Boolean(c.verifiedName)
                        })
                    }
                }
            }
            client.emit(Events.CONTACTS_UPSERT, contacts)
        })
        sock.ev.on('contacts.update', async (contacts) => {
            if (!Array.isArray(contacts)) {
                client.emit(Events.CONTACTS_UPDATE, contacts)
                return
            }
            const resolved = []
            for (const c of contacts) {
                if (!c || !c.id) continue
                let targetId = c.id
                if (targetId.endsWith('@lid') && client.users?.getPnForLid) {
                    const pn = await client.users.getPnForLid(targetId).catch(() => null)
                    if (pn) targetId = pn
                }
                if (client.contacts) {
                    const patch = {
                        id: targetId,
                        ...(c.id.endsWith('@lid') ? { lid: c.id } : (c.lid ? { lid: c.lid } : {})),
                        ...(c.name ? { name: c.name } : {}),
                        ...(c.notify ? { notify: c.notify } : {}),
                        ...(c.verifiedName ? { verifiedName: c.verifiedName } : {}),
                        ...(c.imgUrl && c.imgUrl !== 'changed' ? { picture: c.imgUrl } : {})
                    }
                    client.contacts.set(targetId, patch)
                    resolved.push(client.contacts.get(targetId) || { ...c, id: targetId })
                } else {
                    resolved.push({ ...c, id: targetId })
                }
            }
            client.emit(Events.CONTACTS_UPDATE, resolved)
        })

        // 7. Group & community events (participants, updates, upsert, member tags, join requests)
        sock.ev.on('group-participants.update', (update) => {
            client.emit(Events.GROUP_PARTICIPANTS_UPDATE, new GroupParticipantsUpdateEvent(update))
        })
        sock.ev.on('groups.update', (updates) => {
            client.emit(Events.GROUP_UPDATE, new GroupUpdateEvent(updates))
        })
        sock.ev.on('groups.upsert', (groups) => {
            client.emit(Events.GROUP_UPSERT, groups)
        })
        sock.ev.on('group.member-tag.update', (update) => {
            client.emit(Events.GROUP_MEMBER_TAG_UPDATE, update)
        })
        sock.ev.on('group.join-request', (req) => {
            client.emit(Events.GROUP_JOIN_REQUEST, req)
        })
        sock.ev.on('community-owner.update', (update) => {
            client.emit(Events.COMMUNITY_OWNER_UPDATE, update)
        })

        // 8. Blocklist, LID mapping, Labels, Channels/Newsletters & Settings
        sock.ev.on('blocklist.update', (update) => {
            client.emit(Events.BLOCKLIST_UPDATE, update)
        })
        sock.ev.on('lid-mapping.update', (mapping) => {
            if (client.contacts?.lidToPnMap && mapping) {
                const items = Array.isArray(mapping) ? mapping : [mapping]
                for (const item of items) {
                    if (item?.lid && item?.pn) {
                        const cleanLid = String(item.lid).replace(/:.*?@/, '@')
                        const cleanPn = String(item.pn).replace(/:.*?@/, '@')
                        client.contacts.lidToPnMap.set(cleanLid, cleanPn)
                    }
                }
            }
            client.emit(Events.LID_MAPPING_UPDATE, mapping)
        })
        sock.ev.on('newsletter.reaction', (data) => {
            client.emit(Events.CHANNEL_REACTION, data)
        })
        sock.ev.on('newsletter.view', (data) => {
            client.emit(Events.CHANNEL_VIEW, data)
        })
        sock.ev.on('newsletter-settings.update', (data) => {
            client.emit(Events.CHANNEL_SETTINGS_UPDATE, data)
        })
        sock.ev.on('newsletter-participants.update', (data) => {
            client.emit(Events.CHANNEL_PARTICIPANTS_UPDATE, data)
        })
        sock.ev.on('labels.edit', (label) => {
            client.emit(Events.LABEL_EDIT, label)
        })
        sock.ev.on('labels.association', (assoc) => {
            client.emit(Events.LABEL_ASSOCIATION, assoc)
        })
        sock.ev.on('settings.update', (settings) => {
            client.emit(Events.SETTINGS_UPDATE, settings)
        })
        sock.ev.on('limit-sharing.update', (update) => {
            client.emit(Events.LIMIT_SHARING_UPDATE, update)
        })

        // 9. Chats (upsert, update, delete, lock)
        sock.ev.on('chats.upsert', (chats) => {
            client.emit(Events.CHAT_UPSERT, chats)
        })
        sock.ev.on('chats.update', (updates) => {
            client.emit(Events.CHAT_UPDATE, new ChatUpdateEvent(updates))
        })
        sock.ev.on('chats.delete', (chatIds) => {
            client.emit(Events.CHAT_DELETE, new ChatDeleteEvent(chatIds))
        })
        sock.ev.on('chats.lock', (lockData) => {
            client.emit(Events.CHAT_LOCK, lockData)
        })

        // 10. VoIP incoming calls & status
        const handledCallOffers = new Set()
        const pendingCallOffers = new Map()
        const registerCallOffer = (id, ctx) => {
            if (!id) return false
            const normId = String(id).toLowerCase()
            if (handledCallOffers.has(normId)) return true
            handledCallOffers.add(normId)
            if (ctx) pendingCallOffers.set(normId, ctx)
            const timer = setTimeout(() => {
                handledCallOffers.delete(normId)
                pendingCallOffers.delete(normId)
            }, 60000)
            if (typeof timer.unref === 'function') timer.unref()
            return false
        }

        sock.ev.on('call.received', (incomingCall) => {
            const callCtx = new CallContext(client, { ...incomingCall, direction: 'inbound' })
            if (registerCallOffer(incomingCall?.id, callCtx)) return
            client.emit(Events.CALL_INCOMING, callCtx)
        })

        sock.ev.on('call.updated', (updateData) => {
            if (updateData?.callId) {
                const pending = pendingCallOffers.get(String(updateData.callId).toLowerCase())
                if (pending && typeof updateData.isVideo === 'boolean') {
                    pending.isVideo = updateData.isVideo
                }
            }
            client.emit(Events.CALL_UPDATED, updateData)
        })

        sock.ev.on('call.created', (data) => client.emit(Events.CALL_CREATED, data))
        sock.ev.on('call.ringing', (data) => client.emit(Events.CALL_RINGING, data))
        sock.ev.on('call.connected', (data) => client.emit(Events.CALL_CONNECTED, data))
        sock.ev.on('call.ended', (data) => client.emit(Events.CALL_ENDED, data))

        sock.ev.on('call', (calls) => {
            client.emit(Events.CALL_STATUS, calls)
            if (Array.isArray(calls)) {
                for (const call of calls) {
                    if (call.status === 'offer') {
                        const callCtx = new CallContext(client, { ...call, direction: 'inbound' })
                        if (registerCallOffer(call.id, callCtx)) continue
                        client.emit(Events.CALL_INCOMING, callCtx)
                    }
                }
            }
        })

        // 11. Full messaging history synchronization
        sock.ev.on('messaging-history.set', (syncData) => {
            if (client._isDestroyed || client.sock !== sock) return
            HistoryEngine.process(client, syncData, sock).catch((err) => {
                if (client._isDestroyed || client.sock !== sock) return
                client.emit(Events.ERROR, err)
            })
        })
    }
}

exports.EventNormalizer = EventNormalizer
exports.default = EventNormalizer
