"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

const {
  createAddress,
  addressToString,
  encrypt,
  decrypt,
  processPreKeyBundle
} = require("libsignal")
const {
  hasOpenSession,
  pickOpenLegacySession
} = require("libsignal/session-format")
const { generateSignalPubKey } = require("../Utils")
const { 
  isHostedLidUser, 
  isHostedPnUser, 
  isLidUser, 
  isPnUser, 
  jidDecode, 
  transferDevice, 
  WAJIDDomains 
} = require("../WABinary")
const { SenderKeyName } = require("./Group/sender-key-name")
const { SenderKeyRecord } = require("./Group/sender-key-record")
const {
  GroupCipher, 
  GroupSessionBuilder, 
  SenderKeyDistributionMessage
} = require("./Group")
const { LRUCache } = require("lru-cache")
const { LIDMappingStore } = require("./lid-mapping") 

function makeLibSignalRepository(auth, logger, pnToLIDFunc) {
    const lidMapping = new LIDMappingStore(auth.keys, logger, pnToLIDFunc)
    const storage = signalStorage(auth, lidMapping)
    const parsedKeys = auth.keys
    const signalOptions = { sessionFormat: 'legacy', logger }
    const getSessionTxKey = (fallback) => auth.creds?.me?.id || fallback
    const migratedSessionCache = new LRUCache({
        ttl: 3 * 24 * 60 * 60 * 1000, // 7 days
        ttlAutopurge: true,
        updateAgeOnGet: true
    })
    
    const repository = {
        decryptGroupMessage({ group, authorJid, msg }) {
            const decryptWithAuthor = (author) => {
                const senderName = jidToSignalSenderKeyName(group, author)
                const cipher = new GroupCipher(storage, senderName)
                return cipher.decrypt(msg)
            }
            
            // Use transaction to ensure atomicity
            return parsedKeys.transaction(async () => {
                try {
                    return await decryptWithAuthor(authorJid)
                }
                
                catch (error) {
                    if (!isMissingSenderKeySessionError(error)) {
                        throw error
                    }
                    
                    const alternateAuthorJid = await getAlternateSenderKeyAuthor(authorJid, lidMapping)
                    
                    if (!alternateAuthorJid || alternateAuthorJid === authorJid) {
                        throw error
                    }
                    
                    logger.debug({ group, authorJid, alternateAuthorJid }, 'retrying group decrypt with alternate sender key identity')
                    return await decryptWithAuthor(alternateAuthorJid)
                }
            }, group)
        },
        
        async processSenderKeyDistributionMessage({ item, authorJid }) {
            const builder = new GroupSessionBuilder(storage)
            
            if (!item.groupId) {
                throw new Error('Group ID is required for sender key distribution message')
            }
            
            const senderName = jidToSignalSenderKeyName(item.groupId, authorJid)
            const senderMsg = new SenderKeyDistributionMessage(null, null, null, null, item.axolotlSenderKeyDistributionMessage)
            const senderNameStr = senderName.toString()
            const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr])
            
            if (!senderKey) {
                await storage.storeSenderKey(senderName, new SenderKeyRecord())
            }
            
            return parsedKeys.transaction(async () => {
                const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr])
                
                if (!senderKey) {
                    await storage.storeSenderKey(senderName, new SenderKeyRecord())
                }
                
                await builder.process(senderName, senderMsg)

                const alternateAuthorJid = await getAlternateSenderKeyAuthor(authorJid, lidMapping)

                if (alternateAuthorJid && alternateAuthorJid !== authorJid) {
                    const primarySenderName = senderName.toString()
                    const alternateSenderName = jidToSignalSenderKeyName(item.groupId, alternateAuthorJid).toString()
                    const { [primarySenderName]: primarySenderKey } = await auth.keys.get('sender-key', [primarySenderName])

                    if (primarySenderKey) {
                        await auth.keys.set({ 'sender-key': { [alternateSenderName]: primarySenderKey } })
                    }
                }
            }, item.groupId)
        },
        
        async decryptMessage({ jid, type, ciphertext }) {
            const addr = jidToSignalProtocolAddress(jid)
            
            // If it's not a sync message, we need to ensure atomicity
            // For regular messages, we use a transaction to ensure atomicity
            return parsedKeys.transaction(async () => {
                if (type !== 'pkmsg' && type !== 'msg') {
                    return undefined
                }
                
                const result = await decrypt(storage, addr, { type, ciphertext }, signalOptions)
                return Buffer.from(result)
            }, getSessionTxKey(jid))
        },
        
        async encryptMessage({ jid, data }) {
            const addr = jidToSignalProtocolAddress(jid)
            
            // Use transaction to ensure atomicity
            return parsedKeys.transaction(async () => {
                const { type, ciphertext } = await encrypt(storage, addr, data, signalOptions)
                
                return { type, ciphertext: Buffer.from(ciphertext) }
            }, getSessionTxKey(jid))
        },
        
        async encryptGroupMessage({ group, meId, data }) {
            const senderName = jidToSignalSenderKeyName(group, meId)
            const builder = new GroupSessionBuilder(storage)
            const senderNameStr = senderName.toString()
            
            return parsedKeys.transaction(async () => {
                const { [senderNameStr]: senderKey } = await auth.keys.get('sender-key', [senderNameStr])
                
                if (!senderKey) {
                    await storage.storeSenderKey(senderName, new SenderKeyRecord())
                }
                
                const senderKeyDistributionMessage = await builder.create(senderName)
                const session = new GroupCipher(storage, senderName)
                const ciphertext = await session.encrypt(data)
                
                return {
                    ciphertext,
                    senderKeyDistributionMessage: senderKeyDistributionMessage.serialize()
                }
            }, group)
        },
        
        async injectE2ESession({ jid, session }) {
            logger.trace({ jid }, 'injecting E2EE session')
            
            const addr = jidToSignalProtocolAddress(jid)
            
            return parsedKeys.transaction(async () => {
                await processPreKeyBundle(storage, addr, session, signalOptions)
            }, getSessionTxKey(jid))
        },
        
        jidToSignalProtocolAddress(jid) {
            return addressToString(jidToSignalProtocolAddress(jid))
        },
        
        // Optimized direct access to LID mapping store
        lidMapping,
        
        async validateSession(jid) {
            try {
                const addr = jidToSignalProtocolAddress(jid)
                const session = await storage.loadSession(addressToString(addr))
                
                if (!session) {
                    return { exists: false, reason: 'no session' }
                }
                
                if (!hasOpenSession(session)) {
                    return { exists: false, reason: 'no open session' }
                }
                
                return { exists: true }
            }
            
            catch (error) {
                return { exists: false, reason: 'validation error' }
            }
        },
        
        async deleteSession(jids) {
            if (!jids.length) return
            
            // Convert JIDs to signal addresses and prepare for bulk deletion
            const sessionUpdates = {}
            
            jids.forEach(jid => {
                const addr = jidToSignalProtocolAddress(jid)
                sessionUpdates[addressToString(addr)] = null
            })
            
            // Single transaction for all deletions
            return parsedKeys.transaction(async () => {
                await auth.keys.set({ session: sessionUpdates })
            }, getSessionTxKey(`delete-${jids.length}-sessions`))
        },
        
        async migrateSession(fromJid, toJid) {
            // TODO: use usync to handle this entire mess
            if (!fromJid || (!isLidUser(toJid) && !isHostedLidUser(toJid))) {
                return { migrated: 0, skipped: 0, total: 0 }
            }
            
            // Only support PN to LID migration
            if (!isPnUser(fromJid) && !isHostedPnUser(fromJid)) {
                return { migrated: 0, skipped: 0, total: 1 }
            }
            
            const { user } = jidDecode(fromJid)
            
            logger.debug({ fromJid }, 'bulk device migration - loading all user devices')
            
            // Get user's device list from storage
            const { [user]: userDevices } = await parsedKeys.get('device-list', [user])
            
            if (!userDevices) {
                return { migrated: 0, skipped: 0, total: 0 }
            }
            
            const { device: fromDevice } = jidDecode(fromJid)
            const fromDeviceStr = fromDevice?.toString() || '0'
            
            if (!userDevices.includes(fromDeviceStr)) {
                userDevices.push(fromDeviceStr)
            }
            
            // Filter out cached devices before database fetch
            const uncachedDevices = userDevices.filter(device => {
                const deviceKey = `${user}.${device}`
                return !migratedSessionCache.has(deviceKey)
            })
            
            // Bulk check session existence only for uncached devices
            const deviceSessionKeys = uncachedDevices.map(device => `${user}.${device}`)
            const existingSessions = await parsedKeys.get('session', deviceSessionKeys)
            
            // Step 3: Convert existing sessions to JIDs (only migrate sessions that exist)
            const deviceJids = []
            
            for (const [sessionKey, sessionData] of Object.entries(existingSessions)) {
                if (sessionData) {
                    // Session exists in storage
                    const deviceStr = sessionKey.split('.')[1]
                    
                    if (!deviceStr) continue
                    
                    const deviceNum = parseInt(deviceStr)
                    
                    let jid = deviceNum === 0 ? `${user}@s.whatsapp.net` : `${user}:${deviceNum}@s.whatsapp.net`
                    
                    if (deviceNum === 99) {
                        jid = `${user}:99@hosted`
                    }
                    
                    deviceJids.push(jid)
                }
            }
            
            logger.debug({
                fromJid,
                totalDevices: userDevices.length,
                devicesWithSessions: deviceJids.length,
                devices: deviceJids
            }, 'bulk device migration complete - all user devices processed')
            
            // Single transaction for all migrations
            return parsedKeys.transaction(async () => {
                const migrationOps = deviceJids.map(jid => {
                    const lidWithDevice = transferDevice(jid, toJid)
                    const fromDecoded = jidDecode(jid)
                    const toDecoded = jidDecode(lidWithDevice)
                    
                    return {
                        fromJid: jid,
                        toJid: lidWithDevice,
                        pnUser: fromDecoded.user,
                        lidUser: toDecoded.user,
                        deviceId: fromDecoded.device || 0,
                        fromAddr: jidToSignalProtocolAddress(jid),
                        toAddr: jidToSignalProtocolAddress(lidWithDevice)
                    }
                })
                
                const totalOps = migrationOps.length
                
                let migratedCount = 0
                
                // Bulk fetch PN sessions - already exist (verified during device discovery)
                const pnAddrStrings = Array.from(new Set(migrationOps.map(op => addressToString(op.fromAddr))))
                const pnSessions = await parsedKeys.get('session', pnAddrStrings)
                
                // Prepare bulk session updates (PN → LID migration + deletion)
                const sessionUpdates = {}
                
                for (const op of migrationOps) {
                    const pnAddrStr = addressToString(op.fromAddr)
                    const lidAddrStr = addressToString(op.toAddr)
                    const pnSession = pnSessions[pnAddrStr]
                    
                    if (pnSession && hasOpenSession(pnSession)) {
                        // Queue for bulk update: copy to LID, delete from PN
                        sessionUpdates[lidAddrStr] = pnSession
                        sessionUpdates[pnAddrStr] = null
                        migratedCount++
                    }
                }
                
                // Single bulk session update for all migrations
                if (Object.keys(sessionUpdates).length > 0) {
                    await parsedKeys.set({ session: sessionUpdates })
                    
                    logger.debug({ migratedSessions: migratedCount }, 'bulk session migration complete')
                    
                    // Cache device-level migrations
                    for (const op of migrationOps) {
                        if (sessionUpdates[addressToString(op.toAddr)]) {
                            const deviceKey = `${op.pnUser}.${op.deviceId}`
                            migratedSessionCache.set(deviceKey, true)
                        }
                    }
                }
                
                const skippedCount = totalOps - migratedCount
                
                return { migrated: migratedCount, skipped: skippedCount, total: totalOps }
            }, getSessionTxKey(`migrate-${deviceJids.length}-sessions-${jidDecode(toJid)?.user}`))
        }
    }
    
    return repository
}

const jidToSignalProtocolAddress = (jid) => {
    const decoded = jidDecode(jid)
    const { user, device, server, domainType } = decoded
    
    if (!user) {
        throw new Error(`JID decoded but user is empty: "${jid}" -> user: "${user}", server: "${server}", device: ${device}`)
    }
    
    const signalUser = domainType !== WAJIDDomains.WHATSAPP ? `${user}_${domainType}` : user
    const finalDevice = device || 0
    
    if (device === 99 && decoded.server !== 'hosted' && decoded.server !== 'hosted.lid') {
        throw new Error('Unexpected non-hosted device JID with device 99. This ID seems invalid. ID:' + jid)
    }
    
    return createAddress(signalUser, finalDevice)
}

const jidToSignalSenderKeyName = (group, user) => {
    const addr = jidToSignalProtocolAddress(user)
    return new SenderKeyName(group, {
        id: addr.name,
        deviceId: addr.deviceId,
        toString: () => addressToString(addr)
    })
}

const getAlternateSenderKeyAuthor = async (authorJid, lidMapping) => {
    if (isPnUser(authorJid) || isHostedPnUser(authorJid)) {
        return await lidMapping.getLIDForPN(authorJid)
    }

    if (isLidUser(authorJid) || isHostedLidUser(authorJid)) {
        return await lidMapping.getPNForLID(authorJid)
    }

    return null
}

const isMissingSenderKeySessionError = (error) => {
    const message = error?.message || error?.toString?.() || ''
    return message.includes('No session found to decrypt message')
}

function signalStorage({ creds, keys }, lidMapping) {
    // Shared function to resolve PN signal address to LID if mapping exists
    const resolveLIDSignalAddress = async (id) => {
        if (id.includes('.')) {
            const [deviceId, device] = id.split('.')
            const [user, domainType_] = deviceId.split('_')
            const domainType = parseInt(domainType_ || '0')
            
            if (domainType === WAJIDDomains.LID || domainType === WAJIDDomains.HOSTED_LID) return id
            
            const pnJid = `${user}${device !== '0' ? `:${device}` : ''}@${domainType === WAJIDDomains.HOSTED ? 'hosted' : 's.whatsapp.net'}`
            const lidForPN = await lidMapping.getLIDForPN(pnJid)
            
            if (lidForPN) {
                const lidAddr = jidToSignalProtocolAddress(lidForPN)
                return addressToString(lidAddr)
            }
        }
        
        return id
    }

    const extractRemoteIdentityKey = (session) => {
        if (!session || typeof session !== 'object' || ArrayBuffer.isView(session)) {
            return null
        }

        const open = pickOpenLegacySession(session)
        const key = open?.indexInfo?.remoteIdentityKey

        if (!key) {
            return null
        }

        if (key instanceof Uint8Array) {
            return key
        }

        if (typeof key === 'string') {
            return Buffer.from(key, 'base64')
        }

        return null
    }

    const loadSession = async (id) => {
        try {
            const wireJid = await resolveLIDSignalAddress(id)
            const { [wireJid]: sess } = await keys.get('session', [wireJid])
            return sess ?? null
        }

        catch (e) {
            return null
        }
    }
    
    return {
        getLocalIdentity: () => {
            const { signedIdentityKey, registrationId } = creds
            return {
                identityKeyPair: {
                    private: Buffer.from(signedIdentityKey.private),
                    public: Buffer.from(generateSignalPubKey(signedIdentityKey.public))
                },
                registrationId
            }
        },
        loadSession,
        loadIdentity: async (id) => {
            const sess = await loadSession(id)
            return extractRemoteIdentityKey(sess)
        },
        commit: async (writes) => {
            const mutations = {}

            if (writes.sessions) {
                const sessionMutations = {}
                for (const [id, session] of Object.entries(writes.sessions)) {
                    const wireJid = await resolveLIDSignalAddress(id)
                    sessionMutations[wireJid] = session
                }
                mutations.session = sessionMutations
            }

            if (writes.preKeys) {
                mutations['pre-key'] = writes.preKeys
            }

            if (Object.keys(mutations).length > 0) {
                await keys.set(mutations)
            }
        },
        isTrustedIdentity: () => {
            return true // todo: implement
        },
        loadPreKey: async (id) => {
            const keyId = id.toString()
            const { [keyId]: key } = await keys.get('pre-key', [keyId])
            
            if (key) {
                return {
                    private: Buffer.from(key.private),
                    public: Buffer.from(key.public)
                }
            }

            return null
        },
        loadSignedPreKey: () => {
            const key = creds.signedPreKey
            if (!key) {
                return null
            }

            return {
                keyPair: {
                    private: Buffer.from(key.keyPair.private),
                    public: Buffer.from(key.keyPair.public)
                },
                signature: Buffer.from(key.signature)
            }
        },
        loadSenderKey: async (senderKeyName) => {
            const keyId = senderKeyName.toString()
            const { [keyId]: key } = await keys.get('sender-key', [keyId])
            
            if (key) {
                return SenderKeyRecord.deserialize(key)
            }
            
            return new SenderKeyRecord()
        },
        storeSenderKey: async (senderKeyName, key) => {
            const keyId = senderKeyName.toString()
            const serialized = JSON.stringify(key.serialize())
            await keys.set({ 'sender-key': { [keyId]: Buffer.from(serialized, 'utf-8') } })
        }
    }
}

module.exports = {
  makeLibSignalRepository
}
