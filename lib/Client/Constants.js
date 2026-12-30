"use strict"

Object.defineProperty(exports, "__esModule", { value: true })

/**
 * High-level semantic event names for WaClient
 */
const Events = Object.freeze({
    // Connection Lifecycle
    INIT: 'init',
    CONNECTING: 'connecting',
    STATUS_CHANGE: 'status.change',
    QR_CODE: 'qr',
    PAIRING_CODE: 'pairing.code',
    PAIRING_SUCCESS: 'pairing.success',
    CONNECTED: 'connected',
    DISCONNECTED: 'disconnected',
    LOGGED_OUT: 'logged.out',
    CREDS_UPDATE: 'creds.update',

    // Messages
    MESSAGE_RECEIVED: 'message.received',
    MESSAGE_SENT: 'message.sent',
    MESSAGE_UPDATE: 'message.update',
    MESSAGE_DELETE: 'message.delete',
    MESSAGE_REACTION: 'message.reaction',
    MESSAGE_RECEIPT_UPDATE: 'message.receipt.update',
    MESSAGE_MEDIA_UPDATE: 'message.media.update',
    BROADCAST_MESSAGE: 'message.broadcast',
    NOTIFICATION: 'notification',
    HISTORY_SYNC: 'history.sync',
    MESSAGES_HISTORY_SYNC_DONE: 'history.sync',

    // Presence, Contacts & Identity
    PRESENCE_UPDATE: 'presence.update',
    CONTACTS_UPSERT: 'contacts.upsert',
    CONTACTS_UPDATE: 'contacts.update',
    BLOCKLIST_UPDATE: 'blocklist.update',
    LID_MAPPING_UPDATE: 'lid.mapping.update',

    // VoIP & Calls
    CALL_INCOMING: 'call.incoming',
    CALL: 'call.incoming',
    CALL_STATUS: 'call.status',
    CALL_UPDATED: 'call.updated',
    CALL_CREATED: 'call.created',
    CALL_RINGING: 'call.ringing',
    CALL_CONNECTED: 'call.connected',
    CALL_ENDED: 'call.ended',

    // Calendar Events & RSVP
    EVENT_RESPONSE: 'event.response',

    // Group & Community Events
    GROUP_PARTICIPANTS_UPDATE: 'group.participants.update',
    GROUP_UPDATE: 'group.update',
    GROUPS_UPDATE: 'group.update',
    GROUP_UPSERT: 'group.upsert',
    GROUPS_UPSERT: 'group.upsert',
    GROUP_MEMBER_TAG_UPDATE: 'group.member_tag.update',
    GROUP_JOIN_REQUEST: 'group.join_request',
    COMMUNITY_OWNER_UPDATE: 'community.owner.update',

    // Channels / Newsletters
    CHANNEL_REACTION: 'channel.reaction',
    CHANNEL_VIEW: 'channel.view',
    CHANNEL_SETTINGS_UPDATE: 'channel.settings.update',
    CHANNEL_PARTICIPANTS_UPDATE: 'channel.participants.update',

    // Labels & Account Settings
    LABEL_EDIT: 'label.edit',
    LABEL_ASSOCIATION: 'label.association',
    SETTINGS_UPDATE: 'settings.update',
    LIMIT_SHARING_UPDATE: 'limit.sharing.update',

    // Chats
    CHAT_UPSERT: 'chat.upsert',
    CHAT_UPDATE: 'chat.update',
    CHAT_DELETE: 'chat.delete',
    CHAT_LOCK: 'chat.lock',

    // Generic Error
    ERROR: 'error'
})

/**
 * Translation map between canonical dot-notation events and snake_case aliases.
 * Key: Canonical event -> Value: Array of aliases
 */
const CanonicalToLegacyMap = Object.freeze({
    'status.change': ['status_change'],
    'qr': ['pairing_code'],
    'pairing.success': ['pairing_success'],
    'creds.update': ['creds_update'],
    'message.received': ['message_received'],
    'message.sent': ['message_sent'],
    'message.update': ['message_update'],
    'message.delete': ['message_delete'],
    'message.reaction': ['message_reaction'],
    'message.receipt.update': ['message_receipt_update', 'message-receipt.update'],
    'message.media.update': ['messages_media_update', 'messages.media-update'],
    'event.response': ['event_response'],
    'message.broadcast': ['broadcast_message'],
    'presence.update': ['presence_update'],
    'contacts.upsert': ['contacts_upsert'],
    'contacts.update': ['contacts_update'],
    'lid.mapping.update': ['lid_mapping_update', 'lid-mapping.update'],
    'group.participants.update': ['group_participants_update'],
    'group.update': ['GROUPS_UPDATE', 'group_update'],
    'group.upsert': ['GROUPS_UPSERT', 'group_upsert'],
    'group.member_tag.update': ['group_member_tag_update'],
    'group.join_request': ['group_join_request', 'group.join-request'],
    'community.owner.update': ['community_owner_update', 'community-owner.update'],
    'channel.reaction': ['channel_reaction', 'newsletter.reaction'],
    'channel.view': ['channel_view', 'newsletter.view'],
    'channel.settings.update': ['channel_settings_update', 'newsletter-settings.update'],
    'channel.participants.update': ['channel_participants_update', 'newsletter-participants.update'],
    'label.edit': ['label_edit', 'labels.edit'],
    'label.association': ['label_association', 'labels.association'],
    'settings.update': ['settings_update'],
    'limit.sharing.update': ['limit_sharing_update', 'limit-sharing.update'],
    'blocklist.update': ['blocklist_update'],
    'call.incoming': ['call', 'incoming_call'],
    'call.status': ['call_status'],
    'call.updated': ['call_updated'],
    'chat.upsert': ['chat_upsert', 'chats_upsert'],
    'chat.update': ['chat_update'],
    'chat.delete': ['chat_delete'],
    'chat.lock': ['chat_lock', 'chats_lock'],
    'history.sync': ['messages_history_sync_done']
})

// Fast reverse lookup map
const LegacyToCanonicalMap = Object.freeze(
    Object.entries(CanonicalToLegacyMap).reduce((acc, [canon, legals]) => {
        legals.forEach(leg => acc[leg] = canon)
        return acc
    }, {})
)

/**
 * Connection states for WaClient state machine
 */
const ConnectionStatus = Object.freeze({
    IDLE: 'idle',
    INITIALIZING: 'initializing',
    CONNECTING: 'connecting',
    QR_READY: 'qr_ready',
    PAIRING_READY: 'pairing_ready',
    CONNECTED: 'connected',
    RECONNECTING: 'reconnecting',
    LOGGED_OUT: 'logged_out',
    DISCONNECTED: 'disconnected'
})

/**
 * Presence states for WaClient
 */
const PresenceStatus = Object.freeze({
    AVAILABLE: 'available',
    UNAVAILABLE: 'unavailable',
    COMPOSING: 'composing',
    RECORDING: 'recording',
    PAUSED: 'paused'
})

/**
 * Session status enum for WaClient
 */
const SessionStatus = Object.freeze({
    CONNECTING: 'connecting',
    PAIRING_CODE: 'pairing_code',
    PAIRING_SUCCESS: 'pairing_success',
    PAIRING_FAILED: 'pairing_failed',
    LOGGED_OUT: 'logged_out',
    CONNECTED: 'connected',
    DISCONNECTED: 'disconnected'
})

/**
 * Disconnect reasons enum for WaClient
 */
const DisconnectReasons = Object.freeze({
    MANUAL_DISCONNECT: 'manual_disconnect',
    LOGGED_OUT: 'logged_out',
    PAIRING_FAILED: 'pairing_failed',
    CONNECTION_ERROR: 'connection_error',
    RESTART_REQUIRED: 'restart_required',
    UNAVAILABLE_SERVICE: 'unavailable_service',
    SERVICE_UNAVAILABLE: 'unavailable_service',
    UNKNOWN: 'unknown',
    QR_READ_ATTEMPTS_ENDED: 'qr_read_attempts_ended',
    BAD_SESSION: 'bad_session',
    CONNECTION_LOST: 'connection_lost',
    CONNECTION_CLOSED: 'connection_closed',
    CONNECTION_REPLACED: 'connection_replaced',
    MULTIDEVICE_MISMATCH: 'multidevice_mismatch',
    TIMED_OUT: 'timed_out',
    TIMEOUT: 'timed_out',
    FORBIDDEN: 'forbidden',
    UNAUTHORIZED: 'unauthorized'
})

exports.Events = Events
exports.ConnectionStatus = ConnectionStatus
exports.CanonicalToLegacyMap = CanonicalToLegacyMap
exports.LegacyToCanonicalMap = LegacyToCanonicalMap
exports.PresenceStatus = PresenceStatus
exports.SessionStatus = SessionStatus
exports.DisconnectReasons = DisconnectReasons
