"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const { JidNormalizer } = require("../Normalizers/JidNormalizer")

class CommunityManager {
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
     * Cria uma nova comunidade (grupo pai de avisos)
     * @param {string} subject - Nome da comunidade
     * @param {string} [description=''] - Descrição da comunidade
     */
    async create(subject, description = '') {
        const sock = this._getSock()
        if (!sock.communityCreate) {
            throw new Error('communityCreate indisponível no socket.')
        }
        return sock.communityCreate(subject, description)
    }

    /**
     * Obtém metadados da comunidade
     * @param {string} communityJid
     */
    async getMetadata(communityJid) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(communityJid)
        if (!sock.communityMetadata) {
            throw new Error('communityMetadata indisponível no socket.')
        }
        return sock.communityMetadata(targetJid)
    }

    /**
     * Cria um novo subgrupo já vinculado à comunidade
     * @param {string} communityJid
     * @param {string} subject - Nome do subgrupo
     * @param {string[]} [participants=[]]
     */
    async createSubgroup(communityJid, subject, participants = []) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(communityJid)
        const jids = participants.map(JidNormalizer.toJid)
        if (!sock.communityCreateGroup) {
            throw new Error('communityCreateGroup indisponível no socket.')
        }
        return sock.communityCreateGroup(subject, jids, targetJid)
    }

    /**
     * Vincula um grupo existente à comunidade
     * @param {string} communityJid
     * @param {string} groupJid
     */
    async linkSubgroup(communityJid, groupJid) {
        const sock = this._getSock()
        const parentJid = JidNormalizer.toJid(communityJid)
        const childJid = JidNormalizer.toJid(groupJid)
        if (!sock.communityLinkGroup) {
            throw new Error('communityLinkGroup indisponível no socket.')
        }
        return sock.communityLinkGroup(childJid, parentJid)
    }

    /**
     * Desvincula um subgrupo da comunidade
     * @param {string} communityJid
     * @param {string} groupJid
     */
    async unlinkSubgroup(communityJid, groupJid) {
        const sock = this._getSock()
        const parentJid = JidNormalizer.toJid(communityJid)
        const childJid = JidNormalizer.toJid(groupJid)
        if (!sock.communityUnlinkGroup) {
            throw new Error('communityUnlinkGroup indisponível no socket.')
        }
        return sock.communityUnlinkGroup(childJid, parentJid)
    }

    /**
     * Retorna a lista de subgrupos vinculados à comunidade
     * @param {string} communityJid
     */
    async getSubgroups(communityJid) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(communityJid)
        if (!sock.communityFetchLinkedGroups) {
            throw new Error('communityFetchLinkedGroups indisponível no socket.')
        }
        return sock.communityFetchLinkedGroups(targetJid)
    }

    /**
     * Sai da comunidade
     * @param {string} communityJid
     */
    async leave(communityJid) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(communityJid)
        if (!sock.communityLeave) {
            throw new Error('communityLeave indisponível no socket.')
        }
        return sock.communityLeave(targetJid)
    }

    /**
     * Altera o nome da comunidade
     * @param {string} communityJid
     * @param {string} subject
     */
    async setName(communityJid, subject) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(communityJid)
        if (!sock.communityUpdateSubject) {
            throw new Error('communityUpdateSubject indisponível no socket.')
        }
        return sock.communityUpdateSubject(targetJid, subject)
    }

    /** Lista todas as comunidades em que o usuário participa */
    async getAllCommunities() {
        const sock = this._getSock()
        return sock.communityFetchAllParticipating()
    }

    /** Alias para getAllCommunities */
    async fetchAllParticipating() {
        return this.getAllCommunities()
    }

    /** Retorna subgrupos detalhados (defaultSubGroup, subGroups, linkedGroups) */
    async fetchSubGroups(communityJid) {
        const sock = this._getSock()
        return sock.communityFetchSubGroups(JidNormalizer.toJid(communityJid))
    }

    /** Alias para fetchSubGroups */
    async getSubGroupsDetailed(communityJid) {
        return this.fetchSubGroups(communityJid)
    }

    /** Altera a descrição da comunidade */
    async setDescription(communityJid, description) {
        const sock = this._getSock()
        return sock.communityUpdateDescription(JidNormalizer.toJid(communityJid), description)
    }

    /** Atualiza participantes da comunidade ('add' | 'remove' | 'promote' | 'demote') */
    async updateParticipants(communityJid, participants = [], action = 'add') {
        const sock = this._getSock()
        const list = (Array.isArray(participants) ? participants : [participants]).map(JidNormalizer.toJid)
        return sock.communityParticipantsUpdate(JidNormalizer.toJid(communityJid), list, action)
    }

    async addParticipants(communityJid, participants = []) {
        return this.updateParticipants(communityJid, participants, 'add')
    }

    async removeParticipants(communityJid, participants = []) {
        return this.updateParticipants(communityJid, participants, 'remove')
    }

    async promote(communityJid, participants = []) {
        return this.updateParticipants(communityJid, participants, 'promote')
    }

    async demote(communityJid, participants = []) {
        return this.updateParticipants(communityJid, participants, 'demote')
    }

    /** Convites da comunidade (v1 e v4) */
    async getInviteCode(communityJid) {
        const sock = this._getSock()
        return sock.communityInviteCode(JidNormalizer.toJid(communityJid))
    }

    async revokeInviteCode(communityJid) {
        const sock = this._getSock()
        return sock.communityRevokeInvite(JidNormalizer.toJid(communityJid))
    }

    async joinWithCode(inviteCode) {
        const sock = this._getSock()
        const cleanCode = String(inviteCode || '').replace('https://chat.whatsapp.com/', '').trim()
        return sock.communityAcceptInvite(cleanCode)
    }

    async getInviteInfo(inviteCode) {
        const sock = this._getSock()
        const cleanCode = String(inviteCode || '').replace('https://chat.whatsapp.com/', '').trim()
        return sock.communityGetInviteInfo(cleanCode)
    }

    async acceptInviteV4(key, inviteMessage) {
        const sock = this._getSock()
        return sock.communityAcceptInviteV4(key, inviteMessage)
    }

    async revokeInviteV4(communityJid, invitedJid) {
        const sock = this._getSock()
        return sock.communityRevokeInviteV4(JidNormalizer.toJid(communityJid), JidNormalizer.toJid(invitedJid))
    }

    /** Configurações e permissões da comunidade */
    async updateSetting(communityJid, setting) {
        const sock = this._getSock()
        return sock.communitySettingUpdate(JidNormalizer.toJid(communityJid), setting)
    }

    async setAnnounceOnly(communityJid, announceOnly = true) {
        return this.updateSetting(communityJid, announceOnly ? 'announcement' : 'not_announcement')
    }

    async setLocked(communityJid, locked = true) {
        return this.updateSetting(communityJid, locked ? 'locked' : 'unlocked')
    }

    async setMemberAddMode(communityJid, mode) {
        const sock = this._getSock()
        return sock.communityMemberAddMode(JidNormalizer.toJid(communityJid), mode)
    }

    async setJoinApprovalMode(communityJid, mode) {
        const sock = this._getSock()
        const fn = sock.communityMembershipApprovalMode || sock.communityJoinApprovalMode
        return fn(JidNormalizer.toJid(communityJid), mode)
    }

    async setMembershipApprovalMode(communityJid, mode) {
        return this.setJoinApprovalMode(communityJid, mode)
    }

    async getPendingParticipants(communityJid) {
        const sock = this._getSock()
        return sock.communityRequestParticipantsList(JidNormalizer.toJid(communityJid))
    }

    async approvePendingParticipants(communityJid, participants) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(communityJid)
        const list = (Array.isArray(participants) ? participants : [participants]).map(JidNormalizer.toJid)
        if (sock.communityApprovePendingParticipants) {
            return sock.communityApprovePendingParticipants(targetJid, list)
        }
        return sock.communityRequestParticipantsUpdate(targetJid, list, 'approve')
    }

    async rejectPendingParticipants(communityJid, participants) {
        const sock = this._getSock()
        const targetJid = JidNormalizer.toJid(communityJid)
        const list = (Array.isArray(participants) ? participants : [participants]).map(JidNormalizer.toJid)
        if (sock.communityRejectPendingParticipants) {
            return sock.communityRejectPendingParticipants(targetJid, list)
        }
        return sock.communityRequestParticipantsUpdate(targetJid, list, 'reject')
    }

    async updatePendingParticipants(communityJid, participants, action) {
        const sock = this._getSock()
        const list = (Array.isArray(participants) ? participants : [participants]).map(JidNormalizer.toJid)
        return sock.communityRequestParticipantsUpdate(JidNormalizer.toJid(communityJid), list, action)
    }

    async toggleEphemeral(communityJid, ephemeralExpiration) {
        const sock = this._getSock()
        return sock.communityToggleEphemeral(JidNormalizer.toJid(communityJid), ephemeralExpiration)
    }

    async updatePermissions(communityJid, policies) {
        const sock = this._getSock()
        return sock.communityUpdatePermissions(JidNormalizer.toJid(communityJid), policies)
    }
}

exports.CommunityManager = CommunityManager
exports.default = CommunityManager
