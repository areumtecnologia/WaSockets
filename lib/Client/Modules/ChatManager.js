"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { JidNormalizer } = require("../Normalizers/JidNormalizer")

class ChatManager {
    /**
     * @param {import('../WaClient').WaClient} client
     */
    constructor(client) {
        this.client = client
    }

    _getSock() {
        if (!this.client.sock) {
            throw new Error('Socket is not connected.')
        }
        return this.client.sock
    }

    /**
     * Fixa a conversa no topo
     * @param {string} jid
     */
    async pin(jid) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        return sock.chatModify({ pin: true }, targetJid)
    }

    /**
     * Desafixa a conversa do topo
     * @param {string} jid
     */
    async unpin(jid) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        return sock.chatModify({ pin: false }, targetJid)
    }

    /**
     * Silencia notificações do chat
     * @param {string} jid
     * @param {number} [durationMs=86400000] - Duração em ms (padrão: 24h, null para permanente)
     */
    async mute(jid, durationMs = 86400000) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        return sock.chatModify({ mute: durationMs }, targetJid)
    }

    /**
     * Reativa o som do chat
     * @param {string} jid
     */
    async unmute(jid) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        return sock.chatModify({ mute: null }, targetJid)
    }

    /**
     * Arquiva uma conversa
     * @param {string} jid
     */
    async archive(jid) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        return sock.chatModify({ archive: true }, targetJid)
    }

    /**
     * Desarquiva uma conversa
     * @param {string} jid
     */
    async unarchive(jid) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        return sock.chatModify({ archive: false }, targetJid)
    }

    /**
     * Marca ou desmarca o chat como favorito
     * @param {string} jid
     * @param {boolean} [isFavorite=true]
     */
    async setFavorite(jid, isFavorite = true) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        if (!sock.updateFavorite) {
            throw new Error('updateFavorite indisponível no socket.')
        }
        return sock.updateFavorite(targetJid, isFavorite)
    }

    /**
     * Salva uma anotação interna no contato (recurso exclusivo WaSockets)
     * @param {string} jid
     * @param {string} note
     */
    async setChatNote(jid, note) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        if (!sock.updateChatNote) {
            throw new Error('updateChatNote indisponível no socket.')
        }
        return sock.updateChatNote(targetJid, note)
    }

    /** Remove a anotação interna de um contato */
    async removeChatNote(jid) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        if (!sock.removeChatNote) {
            throw new Error('removeChatNote indisponível no socket.')
        }
        return sock.removeChatNote(targetJid)
    }

    /** Marca conversa como lida */
    async markRead(jid, lastMessages) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        return sock.chatModify({ markRead: true, ...(lastMessages ? { lastMessages } : {}) }, targetJid)
    }

    /** Marca conversa como não lida */
    async markUnread(jid, lastMessages) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        return sock.chatModify({ markRead: false, ...(lastMessages ? { lastMessages } : {}) }, targetJid)
    }

    /** Apaga uma conversa do app */
    async delete(jid, lastMessages) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        return sock.chatModify({ delete: true, ...(lastMessages ? { lastMessages } : {}) }, targetJid)
    }

    /** Limpa o histórico de mensagens de uma conversa */
    async clear(jid, lastMessages) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        return sock.chatModify({ clear: true, ...(lastMessages ? { lastMessages } : {}) }, targetJid)
    }

    /** Limpa mensagem específica via clearMessage */
    async clearMessage(jid, key, timestamp) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        if (sock.clearMessage) {
            return sock.clearMessage(targetJid, key?.raw?.key || key?.key || key, timestamp)
        }
        return sock.chatModify({ clear: { messages: [{ id: key?.id, fromMe: Boolean(key?.fromMe), timestamp }] } }, targetJid)
    }

    /** Apaga uma mensagem apenas para a própria conta (deleteForMe) */
    async deleteForMe(jid, key, timestamp, deleteMedia = false) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(jid)
        const msgKey = key?.raw?.key || key?.key || key
        return sock.chatModify({
            deleteForMe: {
                deleteMedia: Boolean(deleteMedia),
                key: msgKey,
                timestamp
            }
        }, targetJid)
    }

    /** Escape hatch para qualquer modificação de AppState (sock.chatModify) */
    async modify(mod, jid) {
        const sock = this._getSock()
        const targetJid = jid ? JidNormalizer.toJid(jid) : ''
        return sock.chatModify(mod, targetJid)
    }

    /** Ressincroniza coleções do AppState do WhatsApp */
    async resyncAppState(collections, isInitialSync = false) {
        const sock = this._getSock()
        if (!sock.resyncAppState) {
            throw new Error('resyncAppState indisponível no socket.')
        }
        return sock.resyncAppState(collections, Boolean(isInitialSync))
    }
}

exports.ChatManager = ChatManager
exports.default = ChatManager
