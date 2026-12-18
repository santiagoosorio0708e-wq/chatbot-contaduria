import fs from 'fs';
import path from 'path';
import makeWASocket, {
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    Browsers,
    jidNormalizedUser,
    generateMessageIDV2,
    getBinaryNodeChild,
    proto
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import {
    AUTH_FOLDER_PATH,
    SUPABASE_URL,
    SUPABASE_SECRET_KEY,
    USE_PAIRING_CODE,
    PHONE_NUMBER
} from '../config/index.js';
import { geminiService } from './gemini.js';
import { SessionStore } from './sessionStore.js';
import { scheduleGuard } from '../utils/hours.js';
import { sanitizeInput, redactSensitiveData, isPureEmoji, isUnintelligibleOrSingleChar } from '../utils/security.js';

/**
 * Almacén ligero en memoria con TTL y límite estricto de entradas (compatible con CacheStore de Baileys).
 * Necesario para `msgRetryCounterCache` y `userDevicesCache` sin consumir memoria extra en Render Free.
 */
export class TtlCacheStore {
    constructor(ttlMs = 3600000, maxEntries = 500) {
        this.ttlMs = ttlMs;
        this.maxEntries = maxEntries;
        this.store = new Map();
    }

    get(key) {
        const entry = this.store.get(key);
        if (!entry) return undefined;
        if (Date.now() > entry.expiresAt) {
            this.store.delete(key);
            return undefined;
        }
        return entry.value;
    }

    set(key, value) {
        if (this.store.size >= this.maxEntries && !this.store.has(key)) {
            const firstKey = this.store.keys().next().value;
            if (firstKey !== undefined) this.store.delete(firstKey);
        }
        this.store.set(key, {
            value,
            expiresAt: Date.now() + this.ttlMs
        });
    }

    del(key) {
        this.store.delete(key);
    }

    flushAll() {
        this.store.clear();
    }
}

// Cachés compartidos entre reconexiones para reintentos de cifrado Signal (corrige "El mensaje puede demorar en enviarse")
const msgRetryCounterCache = new TtlCacheStore(60 * 60 * 1000, 600);
const userDevicesCache = new TtlCacheStore(5 * 60 * 1000, 400);
const sentMessagesCache = new Map(); // msgId -> proto.IMessage (máx 400 mensajes recientes)
const botSentMessageIds = new Set(); // IDs de mensajes enviados por el propio bot

// Estado global para monitoreo y dashboard web
let botStatus = 'initializing';
let latestQr = null;
let latestPairingCode = null;
let activeSocket = null;
let isShuttingDown = false;
let sessionLinked = false; // Hay un WhatsApp vinculado, aunque esté reconectando
let isConnecting = false;
let reconnectTimeout = null;
let isSyncingContacts = false;

// Control de concurrencia, silenciamiento manual y mapeos de identidad
const processedMessageIds = new Set();
const mutedChats = new Map(); // canonicalId -> expiresAtMs (silenciado por transferencia o respuesta manual de la contadora)
const lidToPhoneMap = new Map(); // lidJid -> rawPhoneDigits
const phoneToLidMap = new Map(); // rawPhoneDigits -> lidJid

// Registro persistente de contactos YA AGREGADOS por la contadora en su agenda
const savedContactsSet = new Set(); // JIDs normalizados (@s.whatsapp.net, @lid) y teléfonos limpios (ej: '57310...')
let hasBootstrappedSavedContacts = false;
let saveContactsTimer = null;

// Agrupación temporal (debounce) por usuario para evitar ráfagas caóticas cuando alguien envía varios mensajes seguidos
const pendingUserBatches = new Map(); // canonicalId -> { texts: [], timer, firstAt, remoteJid, pushName, msgKey }

// Control de inactividad de clientes desconocidos y resúmenes ejecutivos enviados al chat propio ("Tú")
const inactivityTimers = new Map(); // canonicalId -> NodeJS.Timeout
const sentSummaries = new Map();    // canonicalId -> { msgCount: number, timestamp: number }

// Cola ligera para serializar envíos salientes y evitar colisiones de llaves Signal
let outboundSendChain = Promise.resolve();

const SAVED_CONTACTS_NAME = 'saved_contacts.json';
const SAVED_CONTACTS_FILE = path.join(AUTH_FOLDER_PATH, SAVED_CONTACTS_NAME);
const sessionStore = new SessionStore({ url: SUPABASE_URL, key: SUPABASE_SECRET_KEY, folder: AUTH_FOLDER_PATH });
const MANUAL_MUTE_DURATION_MS = 12 * 60 * 60 * 1000; // 12 horas cuando la contadora interviene o recibe transferencia
const USER_DEBOUNCE_MS = 2200; // 2.2 segundos para consolidar mensajes seguidos del mismo usuario
const USER_MAX_BATCH_WAIT_MS = 6000;
const CONTACTS_READY_MAX_WAIT_MS = 60 * 1000; // Espera máxima de la agenda tras conectar, antes de tratar a alguien como desconocido
const CONTACTS_SYNC_MAX_RETRIES = 5;
const RECONNECT_BASE_MS = 3500;
const RECONNECT_MAX_MS = 60 * 1000;
let connectionOpenedAt = 0;
let contactsSyncRetries = 0;
let reconnectAttempts = 0;

function cleanupSocket(sockInstance) {
    if (!sockInstance) return;
    try {
        sockInstance.ev?.removeAllListeners();
        sockInstance.end(undefined);
    } catch (e) {}
}

function pruneSet(setInstance, maxItems = 300) {
    if (setInstance.size > maxItems) {
        const toDelete = Array.from(setInstance).slice(0, 60);
        for (const item of toDelete) setInstance.delete(item);
    }
}

function pruneMap(mapInstance, maxItems = 300) {
    if (mapInstance.size > maxItems) {
        const toDelete = Array.from(mapInstance.keys()).slice(0, 60);
        for (const item of toDelete) mapInstance.delete(item);
    }
}

export function cacheSentMessage(msgId, messageProto) {
    if (!msgId || !messageProto) return;
    sentMessagesCache.set(msgId, messageProto);
    pruneMap(sentMessagesCache, 400);
}

export function getCachedSentMessage(msgId) {
    if (!msgId) return undefined;
    return sentMessagesCache.get(msgId);
}

function extractCleanDigits(jidOrPhone) {
    if (!jidOrPhone || typeof jidOrPhone !== 'string') return '';
    const beforeAt = jidOrPhone.split('@')[0].split(':')[0];
    return beforeAt.replace(/\D/g, '');
}

function normalizeAnyJid(jid) {
    if (!jid || typeof jid !== 'string') return '';
    try {
        return jidNormalizedUser(jid.trim());
    } catch {
        return jid.trim();
    }
}

/**
 * Registra el vínculo bidireccional entre un identificador @lid y un número telefónico @s.whatsapp.net
 */
export function registerLidPhoneLink(lidCandidate, pnCandidate) {
    if (!lidCandidate || !pnCandidate) return;
    const normLid = normalizeAnyJid(lidCandidate);
    if (!normLid.endsWith('@lid')) return;

    const cleanPn = extractCleanDigits(pnCandidate);
    if (cleanPn.length >= 8 && cleanPn.length <= 15) {
        lidToPhoneMap.set(normLid, cleanPn);
        phoneToLidMap.set(cleanPn, normLid);
        pruneMap(lidToPhoneMap, 1000);
        pruneMap(phoneToLidMap, 1000);

        // Si cualquiera de los dos ya estaba marcado como contacto guardado, sincronizar el par
        if (savedContactsSet.has(normLid) || savedContactsSet.has(cleanPn) || savedContactsSet.has(`${cleanPn}@s.whatsapp.net`)) {
            savedContactsSet.add(normLid);
            savedContactsSet.add(cleanPn);
            savedContactsSet.add(`${cleanPn}@s.whatsapp.net`);
        }
    }
}

/**
 * Obtiene un identificador canónico único por persona para que su sesión no se fragmente entre @lid y @s.whatsapp.net
 */
export function getCanonicalChatId(remoteJid, msgKey = null) {
    const norm = normalizeAnyJid(remoteJid);
    if (!norm) return '';

    // En mensajes propios, senderPn/senderLid identifican a la contadora, no al cliente del chat
    if (msgKey?.fromMe) msgKey = null;

    if (norm.endsWith('@lid')) {
        const pnFromKey = extractCleanDigits(msgKey?.senderPn || msgKey?.participantPn || '');
        if (pnFromKey.length >= 8) {
            registerLidPhoneLink(norm, pnFromKey);
            return `${pnFromKey}@s.whatsapp.net`;
        }
        const mappedPn = lidToPhoneMap.get(norm);
        if (mappedPn) {
            return `${mappedPn}@s.whatsapp.net`;
        }
    } else if (norm.endsWith('@s.whatsapp.net')) {
        const lidFromKey = msgKey?.senderLid || msgKey?.participantLid;
        if (lidFromKey) {
            registerLidPhoneLink(lidFromKey, norm);
        }
    }

    return norm;
}

function loadPersistedSavedContacts() {
    try {
        if (fs.existsSync(SAVED_CONTACTS_FILE)) {
            const raw = fs.readFileSync(SAVED_CONTACTS_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed && Array.isArray(parsed.items)) {
                for (const item of parsed.items) {
                    if (typeof item === 'string' && item) {
                        savedContactsSet.add(item);
                    }
                }
            }
            if (parsed && Array.isArray(parsed.lidLinks)) {
                for (const [lid, pn] of parsed.lidLinks) {
                    if (lid && pn) {
                        lidToPhoneMap.set(lid, pn);
                        phoneToLidMap.set(pn, lid);
                    }
                }
            }
            hasBootstrappedSavedContacts = Boolean(parsed?.bootstrapped);
            console.log(`📒 [Contactos] Cargados ${savedContactsSet.size} identificadores de contactos agregados por la contadora.`);
        }
    } catch (err) {
        console.warn('⚠️ [Contactos] No se pudo leer saved_contacts.json:', err.message);
    }
}

function schedulePersistSavedContacts() {
    if (saveContactsTimer) return;
    saveContactsTimer = setTimeout(async () => {
        saveContactsTimer = null;
        try {
            if (!fs.existsSync(AUTH_FOLDER_PATH)) return;
            const payload = {
                bootstrapped: hasBootstrappedSavedContacts,
                updatedAt: new Date().toISOString(),
                items: Array.from(savedContactsSet).slice(-5000),
                lidLinks: Array.from(lidToPhoneMap.entries()).slice(-1000)
            };
            const content = JSON.stringify(payload);
            await fs.promises.writeFile(SAVED_CONTACTS_FILE, content, 'utf8');
            sessionStore.save(SAVED_CONTACTS_NAME, content);
        } catch (err) {
            console.warn('⚠️ [Contactos] No se pudo guardar saved_contacts.json:', err.message);
        }
    }, 1500);
    if (saveContactsTimer.unref) saveContactsTimer.unref();
}

/**
 * Registra o elimina un contacto de la lista de contactos agregados por la contadora.
 */
export function updateSavedContactEntry(contactObj) {
    if (!contactObj || typeof contactObj !== 'object') return;

    const idNorm = normalizeAnyJid(contactObj.id || '');
    const jidNorm = normalizeAnyJid(contactObj.jid || '');
    const lidNorm = normalizeAnyJid(contactObj.lid || '');

    if (lidNorm && (jidNorm.endsWith('@s.whatsapp.net') || idNorm.endsWith('@s.whatsapp.net'))) {
        registerLidPhoneLink(lidNorm, jidNorm || idNorm);
    }

    const identifiers = new Set();
    for (const candidate of [idNorm, jidNorm, lidNorm]) {
        if (!candidate || candidate.endsWith('@g.us') || candidate === 'status@broadcast') continue;
        identifiers.add(candidate);
        if (candidate.endsWith('@s.whatsapp.net') || candidate.endsWith('@c.us')) {
            const digits = extractCleanDigits(candidate);
            if (digits.length >= 8) {
                identifiers.add(digits);
                identifiers.add(`${digits}@s.whatsapp.net`);
                const linkedLid = phoneToLidMap.get(digits);
                if (linkedLid) identifiers.add(linkedLid);
            }
        } else if (candidate.endsWith('@lid')) {
            const linkedPn = lidToPhoneMap.get(candidate);
            if (linkedPn) {
                identifiers.add(linkedPn);
                identifiers.add(`${linkedPn}@s.whatsapp.net`);
            }
        }
    }

    if (identifiers.size === 0) return;

    if (contactObj.isRemovedContact) {
        for (const item of identifiers) {
            savedContactsSet.delete(item);
        }
        schedulePersistSavedContacts();
        return;
    }

    const savedName = typeof contactObj.name === 'string' ? contactObj.name.trim() : '';
    if (contactObj.isSavedContact || savedName.length > 0) {
        for (const item of identifiers) {
            savedContactsSet.add(item);
        }
        schedulePersistSavedContacts();
    }
}

/**
 * Determina si quien escribe YA está agregado en los contactos de la contadora Olga Garcés.
 */
export function isSavedContact(remoteJid, msgKey = null) {
    if (!remoteJid) return false;
    const normRemote = normalizeAnyJid(remoteJid);
    if (savedContactsSet.has(normRemote)) return true;

    if (normRemote.endsWith('@s.whatsapp.net') || normRemote.endsWith('@c.us')) {
        const digits = extractCleanDigits(normRemote);
        if (digits && (savedContactsSet.has(digits) || savedContactsSet.has(`${digits}@s.whatsapp.net`))) {
            return true;
        }
        const lid = phoneToLidMap.get(digits);
        if (lid && savedContactsSet.has(lid)) return true;
    }

    if (normRemote.endsWith('@lid')) {
        const mappedPn = lidToPhoneMap.get(normRemote);
        if (mappedPn && (savedContactsSet.has(mappedPn) || savedContactsSet.has(`${mappedPn}@s.whatsapp.net`))) {
            return true;
        }
    }

    const extraPn = extractCleanDigits(msgKey?.senderPn || msgKey?.participantPn || '');
    if (extraPn && (savedContactsSet.has(extraPn) || savedContactsSet.has(`${extraPn}@s.whatsapp.net`))) {
        return true;
    }

    const extraLid = normalizeAnyJid(msgKey?.senderLid || msgKey?.participantLid || '');
    if (extraLid && savedContactsSet.has(extraLid)) {
        return true;
    }

    return false;
}

export function clearSavedContactsForTest() {
    savedContactsSet.clear();
    lidToPhoneMap.clear();
    phoneToLidMap.clear();
}

/** Si el chat se silenció como @lid y luego se conoció su teléfono, pasa el silencio a la identidad actual. */
function adoptLinkedMute(canonicalId) {
    const linkedLid = phoneToLidMap.get(extractCleanDigits(canonicalId));
    if (!linkedLid || linkedLid === canonicalId || !mutedChats.has(linkedLid)) return;
    if (!mutedChats.has(canonicalId)) mutedChats.set(canonicalId, mutedChats.get(linkedLid));
    mutedChats.delete(linkedLid);
}

export function muteChat(canonicalId, durationMs = MANUAL_MUTE_DURATION_MS) {
    if (!canonicalId || durationMs <= 0) return;
    mutedChats.delete(canonicalId); // Reinsertar para que pruneMap descarte primero los más antiguos
    mutedChats.set(canonicalId, Date.now() + durationMs);
    pruneMap(mutedChats, 300);
}

/**
 * Decide si corresponde enviar el aviso de "fuera de horario".
 * Nunca se envía con la oficina abierta ni en un chat que la contadora está atendiendo ella misma.
 */
export function shouldSendOffHoursNotice(canonicalId, customDateTime = null) {
    if (scheduleGuard.isWithinOperatingHours(customDateTime).isOpen) return false;
    if (isChatMuted(canonicalId)) return false;
    return scheduleGuard.shouldSendOffHoursNotification(canonicalId);
}

/** Envía el aviso y devuelve su texto, o null si no salió. */
async function sendOffHoursNotice(canonicalId, remoteJid) {
    const text = scheduleGuard.getOffHoursMessage();
    // El envío puede esperar en cola: se vuelve a comprobar justo antes de salir
    const sent = await sendReliableMessage(remoteJid, text, () =>
        !scheduleGuard.isWithinOperatingHours().isOpen && !isChatMuted(canonicalId));
    if (!sent) scheduleGuard.clearOffHoursNotification(canonicalId);
    return sent ? text : null;
}

function isContactListReady() {
    return hasBootstrappedSavedContacts ||
        (connectionOpenedAt > 0 && Date.now() - connectionOpenedAt > CONTACTS_READY_MAX_WAIT_MS);
}

async function waitForContactList() {
    const deadline = Date.now() + CONTACTS_READY_MAX_WAIT_MS;
    while (!isContactListReady() && !isShuttingDown && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 500));
    }
}

export function isChatMuted(canonicalId) {
    if (!canonicalId) return false;
    adoptLinkedMute(canonicalId);
    const exp = mutedChats.get(canonicalId);
    if (!exp) return false;
    if (Date.now() > exp) {
        mutedChats.delete(canonicalId);
        return false;
    }
    return true;
}

function cancelUserTimers(canonicalId) {
    if (inactivityTimers.has(canonicalId)) {
        clearTimeout(inactivityTimers.get(canonicalId));
        inactivityTimers.delete(canonicalId);
    }
    if (pendingUserBatches.has(canonicalId)) {
        clearTimeout(pendingUserBatches.get(canonicalId).timer);
        pendingUserBatches.delete(canonicalId);
    }
}

/**
 * Espera brevemente si el socket está reconectando y envía el mensaje con almacenamiento en caché `getMessage`
 * para responder de inmediato a cualquier `<receipt type="retry">` de Signal.
 */
async function sendReliableMessage(targetJid, textContent, shouldStillSend = () => true) {
    if (!targetJid || !textContent) return null;

    const executeSend = async () => {
        // Si el socket está en plena micro-reconexión, esperar hasta 8s a que esté listo
        let waited = 0;
        while ((!activeSocket || botStatus !== 'ready') && !isShuttingDown && waited < 8000) {
            await new Promise(r => setTimeout(r, 400));
            waited += 400;
        }

        const sock = activeSocket;
        if (!sock || isShuttingDown) {
            throw new Error('Socket de WhatsApp no disponible para enviar mensaje');
        }
        if (!shouldStillSend()) return null;

        const payload = {
            text: textContent,
            linkPreview: null
        };

        const preGeneratedId = generateMessageIDV2(sock.user?.id);
        botSentMessageIds.add(preGeneratedId);
        pruneSet(botSentMessageIds, 500);

        // Pre-registrar en caché antes de enviar por la red para cubrir reintentos instantáneos (0ms)
        cacheSentMessage(preGeneratedId, {
            extendedTextMessage: { text: textContent }
        });

        const sendWithTimeout = (sockInstance, opts) => {
            let timer;
            const timeoutP = new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Timeout de envío en WhatsApp (15s)')), 15000);
                if (timer.unref) timer.unref();
            });
            return Promise.race([
                sockInstance.sendMessage(targetJid, payload, opts),
                timeoutP
            ]).finally(() => clearTimeout(timer));
        };

        try {
            const sentMsg = await sendWithTimeout(sock, { messageId: preGeneratedId });
            if (sentMsg?.key?.id && sentMsg?.message) {
                botSentMessageIds.add(sentMsg.key.id);
                cacheSentMessage(sentMsg.key.id, sentMsg.message);
            }
            return sentMsg;
        } catch (firstErr) {
            console.warn(`⚠️ [WhatsApp Envío] Reintentando envío a ${targetJid} refrescando sesiones de dispositivos...`);
            const retrySock = activeSocket || sock;
            const retryId = generateMessageIDV2(retrySock.user?.id);
            botSentMessageIds.add(retryId);
            cacheSentMessage(retryId, {
                extendedTextMessage: { text: textContent }
            });
            const retryMsg = await sendWithTimeout(retrySock, {
                messageId: retryId,
                useUserDevicesCache: false
            });
            if (retryMsg?.key?.id && retryMsg?.message) {
                botSentMessageIds.add(retryMsg.key.id);
                cacheSentMessage(retryMsg.key.id, retryMsg.message);
            }
            return retryMsg;
        }
    };

    outboundSendChain = outboundSendChain.catch(() => {}).then(executeSend);
    try {
        return await outboundSendChain;
    } catch (err) {
        console.error(`❌ [WhatsApp Error al enviar a ${targetJid}]:`, redactSensitiveData(err.message));
        return null;
    }
}

/**
 * Sincroniza la colección `critical_unblock_low` de WhatsApp App State (donde residen los contactos guardados).
 */
async function syncSavedContactsFromAppState(sock) {
    if (!sock || isSyncingContacts || isShuttingDown) return;
    if (!sock.authState?.creds?.myAppStateKeyId) return;

    isSyncingContacts = true;
    try {
        // Si aún no hemos descargado el snapshot inicial completo de contactos guardados en esta sesión,
        // forzamos versión null por única vez para obtener toda la libreta de contactos de la contadora.
        if (!hasBootstrappedSavedContacts) {
            console.log('📒 [Contactos] Descargando lista completa de contactos agregados por la contadora...');
            await sock.authState.keys.set({
                'app-state-sync-version': { critical_unblock_low: null }
            });
        }

        await sock.resyncAppState(['critical_unblock_low'], false);
        if (savedContactsSet.size === 0) {
            // Baileys no lanza error si la descarga falla: una agenda vacía se trata como fallo
            throw new Error('la agenda llegó vacía');
        }
        hasBootstrappedSavedContacts = true;
        contactsSyncRetries = 0;
        schedulePersistSavedContacts();
        console.log(`✅ [Contactos] Sincronización activa completada (${savedContactsSet.size} identificadores registrados).`);
    } catch (err) {
        console.warn('⚠️ [Contactos] Aviso durante sincronización de agenda:', redactSensitiveData(err.message));
        if (!hasBootstrappedSavedContacts && contactsSyncRetries < CONTACTS_SYNC_MAX_RETRIES) {
            contactsSyncRetries += 1;
            const retry = setTimeout(() => {
                if (activeSocket === sock) syncSavedContactsFromAppState(sock).catch(() => {});
            }, 10000 * contactsSyncRetries);
            if (retry.unref) retry.unref();
        }
    } finally {
        isSyncingContacts = false;
    }
}

// Envía el resumen del lead/caso al chat personal de la contadora ("Tú" / Note to Self)
async function sendLeadSummaryToSelf(canonicalId, pushName, statusReason) {
    try {
        const sock = activeSocket;
        if (!sock || !sock.user?.id) return;
        const myJid = jidNormalizedUser(sock.user.id);
        if (!myJid) return;

        const currentCount = geminiService.getMessageCount(canonicalId);
        const previous = sentSummaries.get(canonicalId);
        if (previous && previous.msgCount === currentCount && (Date.now() - previous.timestamp < 3600000)) {
            return;
        }

        console.log(`🔍 [Resumen Lead] Analizando interacción de ${pushName} (${canonicalId}) para notificar a la contadora...`);
        const summaryText = await geminiService.generateLeadSummary(canonicalId, pushName, statusReason, lidToPhoneMap);

        if (!summaryText) {
            console.log(`ℹ️ [Resumen Lead] ${pushName} no aportó datos contables relevantes. Omitiendo envío a chat propio.`);
            return;
        }

        console.log(`📋 Enviando resumen de asesoría al chat propio de WhatsApp ("Tú" - ${myJid})...`);
        const delivered = await sendReliableMessage(myJid, summaryText);
        if (delivered) {
            console.log(`✅ ¡Resumen de ${pushName} entregado exitosamente en el chat "Tú" de la contadora Olga Garcés!`);
            sentSummaries.set(canonicalId, {
                msgCount: currentCount,
                timestamp: Date.now()
            });
            pruneMap(sentSummaries, 200);
        }
    } catch (err) {
        console.error('❌ Error al enviar resumen al chat propio ("Tú"):', redactSensitiveData(err.message));
    }
}

/**
 * Procesa de forma ordenada el mensaje consolidado de un número desconocido con Estrella (Gemini).
 */
async function processUnknownContactTurn({ canonicalId, remoteJid, pushName, msgKey, combinedText }) {
    // Recién conectado, la agenda puede no haber llegado: esperar para no ofrecer servicios a un cliente conocido
    await waitForContactList();

    // Re-verificar si durante la ventana de espera fue agregado como contacto o silenciado por la contadora
    if (isSavedContact(remoteJid, msgKey) || isChatMuted(canonicalId)) {
        return;
    }

    // Si es una sola letra o ininteligible
    if (isUnintelligibleOrSingleChar(combinedText)) {
        console.log(`❓ [Ininteligible] Mensaje de desconocido ${pushName}.`);
        const unintelligibleReply = "No he entendido tu mensaje. ¿Deseas que te comunique directamente con la contadora Olga Garcés?";
        await sendReliableMessage(remoteJid, unintelligibleReply);
        geminiService.recordManualTurn(canonicalId, combinedText, unintelligibleReply);
        return;
    }

    console.log(`🟢 [Número Desconocido] Procesando consulta de ${pushName} (${canonicalId}) con Estrella...`);

    const sock = activeSocket;
    try {
        if (sock) await sock.sendPresenceUpdate('composing', remoteJid);
    } catch (e) {}

    try {
        const response = await geminiService.generateResponse(canonicalId, combinedText);

        // Si la contadora intervino mientras Gemini pensaba, no pisar su mensaje
        if (isChatMuted(canonicalId) || isSavedContact(remoteJid, msgKey)) {
            console.log(`ℹ️ [Cancelado] La contadora intervino en el chat con ${pushName}. Se omite respuesta automática.`);
            return;
        }

        console.log(`📤 Enviando respuesta de Estrella a ${pushName}...`);
        await sendReliableMessage(remoteJid, response.text);

        if (response.handoff) {
            muteChat(canonicalId);
            console.log(`👤 [Handoff] Chat con ${pushName} transferido a la contadora Olga Garcés.`);
            await sendLeadSummaryToSelf(canonicalId, pushName, 'Cliente solicitó comunicarse con la contadora Olga Garcés');
        } else {
            if (inactivityTimers.has(canonicalId)) {
                clearTimeout(inactivityTimers.get(canonicalId));
            }
            const timer = setTimeout(async () => {
                try {
                    inactivityTimers.delete(canonicalId);
                    await sendLeadSummaryToSelf(canonicalId, pushName, 'Conversación finalizada / Cliente dejó sus datos');
                } catch (timerErr) {
                    console.error('❌ Error en temporizador de resumen:', redactSensitiveData(timerErr.message));
                }
            }, 180000); // 3 minutos de inactividad
            if (timer.unref) timer.unref();
            inactivityTimers.set(canonicalId, timer);
            pruneMap(inactivityTimers, 200);
        }
    } catch (err) {
        console.error(`❌ Error al procesar turno de ${canonicalId}:`, redactSensitiveData(err.message));
    } finally {
        try {
            if (activeSocket) await activeSocket.sendPresenceUpdate('paused', remoteJid);
        } catch (e) {}
    }
}

/**
 * Agrupa mensajes rápidos consecutivos de una misma persona desconocida (ej: "Hola" + "Soy Ana" + "Necesito renta")
 * en una sola consulta coherente para evitar respuestas cruzadas o desordenadas.
 */
function enqueueUnknownContactMessage({ canonicalId, remoteJid, pushName, msgKey, text }) {
    const now = Date.now();
    let batch = pendingUserBatches.get(canonicalId);

    const flushBatch = () => {
        const current = pendingUserBatches.get(canonicalId);
        if (!current) return;
        pendingUserBatches.delete(canonicalId);
        const combinedText = current.texts.join('\n').trim();
        if (!combinedText) return;

        processUnknownContactTurn({
            canonicalId,
            remoteJid: current.remoteJid,
            pushName: current.pushName,
            msgKey: current.msgKey,
            combinedText
        }).catch(err => {
            console.error('❌ Error en cola de usuario:', redactSensitiveData(err.message));
        });
    };

    if (!batch) {
        batch = {
            texts: [text],
            firstAt: now,
            remoteJid,
            pushName,
            msgKey,
            timer: setTimeout(flushBatch, USER_DEBOUNCE_MS)
        };
        if (batch.timer.unref) batch.timer.unref();
        pendingUserBatches.set(canonicalId, batch);
        pruneMap(pendingUserBatches, 200);
    } else {
        batch.texts.push(text);
        batch.remoteJid = remoteJid;
        batch.pushName = pushName || batch.pushName;
        batch.msgKey = msgKey || batch.msgKey;

        clearTimeout(batch.timer);
        const elapsed = now - batch.firstAt;
        const remainingWait = Math.max(300, Math.min(USER_DEBOUNCE_MS, USER_MAX_BATCH_WAIT_MS - elapsed));
        batch.timer = setTimeout(flushBatch, remainingWait);
        if (batch.timer.unref) batch.timer.unref();
    }
}

// Cargar contactos persistidos al arrancar el módulo
loadPersistedSavedContacts();

export async function startWhatsAppClient() {
    if (isShuttingDown) {
        console.log('[WhatsApp] Proceso en apagado seguro. Omitiendo inicio.');
        return;
    }

    if (isConnecting) {
        console.log('⏳ Ya hay una inicialización de WhatsApp en progreso. Omitiendo llamada duplicada.');
        return;
    }

    isConnecting = true;

    if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
    }

    if (activeSocket) {
        console.log('🧹 Limpiando conexión previa de WhatsApp antes de iniciar nueva instancia...');
        cleanupSocket(activeSocket);
        activeSocket = null;
    }

    console.log('🤖 Iniciando Cliente de WhatsApp con Baileys (Ultra Bajo Consumo de RAM)...');
    botStatus = 'initializing';
    latestQr = null;
    latestPairingCode = null;

    try {
        const { state, saveCreds } = await sessionStore.useAuthState();
        sessionLinked = Boolean(state.creds.account);
        // Tras recuperar la copia, la agenda guardada ya está en disco
        if (!hasBootstrappedSavedContacts) loadPersistedSavedContacts();
        const { version, isLatest } = await fetchLatestBaileysVersion();

        console.log(`📦 Versión de Baileys: v${version.join('.')}${isLatest ? ' (última versión)' : ''}`);

        const sock = makeWASocket({
            version,
            logger: pino({ level: 'silent' }),
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
            },
            browser: Browsers.ubuntu('Chrome'),
            printQRInTerminal: false,
            generateHighQualityLinkPreview: false,
            markOnlineOnConnect: false, // Evita quitar notificaciones push al celular de la contadora
            syncFullHistory: false,
            // Permitir INITIAL_BOOTSTRAP para sincronizar lista inicial de contactos y vínculos @lid sin gastar RAM
            shouldSyncHistoryMessage: (msg) => {
                const SyncType = proto?.Message?.HistorySyncNotification?.HistorySyncType;
                return msg?.syncType === SyncType?.INITIAL_BOOTSTRAP || msg?.syncType === SyncType?.PUSH_NAME;
            },
            msgRetryCounterCache,
            userDevicesCache,
            // Crítico para responder a solicitudes de reintento Signal y evitar "El mensaje puede demorar en enviarse"
            getMessage: async (key) => {
                if (!key?.id) return undefined;
                return sentMessagesCache.get(key.id) || undefined;
            },
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 20000
        });

        activeSocket = sock;

        // Guardar credenciales y disparar sincronización de contactos si acaba de llegar la llave App State
        sock.ev.on('creds.update', async (update) => {
            await saveCreds();
            if (update?.myAppStateKeyId && botStatus === 'ready') {
                syncSavedContactsFromAppState(sock).catch(() => {});
            }
        });

        // Sincronizar cambios en tiempo real cuando la contadora agrega o elimina un contacto en su celular
        sock.ws.on('CB:ib,,dirty', (node) => {
            try {
                const dirty = getBinaryNodeChild(node, 'dirty');
                if (dirty?.attrs?.type === 'account_sync') {
                    setTimeout(() => {
                        syncSavedContactsFromAppState(sock).catch(() => {});
                    }, 1500);
                }
            } catch (e) {}
        });

        // Mapeo proactivo de LIDs a números de teléfono reales
        sock.ev.on('chats.phoneNumberShare', ({ lid, jid }) => {
            if (lid && jid) {
                registerLidPhoneLink(lid, jid);
                schedulePersistSavedContacts();
            }
        });

        // Recibir contactos guardados desde App State Sync (`critical_unblock_low` -> `contactAction`)
        sock.ev.on('contacts.upsert', (contacts) => {
            if (Array.isArray(contacts)) {
                for (const c of contacts) {
                    updateSavedContactEntry(c);
                }
            }
        });

        // Recibir metadatos iniciales de conversaciones (vínculos @lid <-> teléfono y nombres guardados)
        sock.ev.on('messaging-history.set', ({ chats, contacts }) => {
            if (Array.isArray(chats)) {
                for (const chat of chats) {
                    if (!chat?.id || chat.id.endsWith('@g.us') || chat.id === 'status@broadcast') continue;
                    if (chat.lidJid && (chat.pnJid || chat.id.endsWith('@s.whatsapp.net'))) {
                        registerLidPhoneLink(chat.lidJid, chat.pnJid || chat.id);
                    } else if (chat.id.endsWith('@lid') && chat.pnJid) {
                        registerLidPhoneLink(chat.id, chat.pnJid);
                    }

                    // Si la conversación 1:1 tiene un nombre de agenda explícito (distinto del pushName y de un número)
                    const chatName = (chat.name || '').trim();
                    const pushDisplay = (chat.displayName || '').trim();
                    if (chatName && chatName !== pushDisplay && !/^[+\d\s().-]+$/.test(chatName)) {
                        updateSavedContactEntry({
                            id: chat.id,
                            jid: chat.pnJid || (chat.id.endsWith('@s.whatsapp.net') ? chat.id : undefined),
                            lid: chat.lidJid || (chat.id.endsWith('@lid') ? chat.id : undefined),
                            name: chatName,
                            isSavedContact: true
                        });
                    }
                }
            }
            if (Array.isArray(contacts)) {
                for (const c of contacts) {
                    if (c?.lid && (c?.jid || c?.id?.endsWith?.('@s.whatsapp.net'))) {
                        registerLidPhoneLink(c.lid, c.jid || c.id);
                    }
                }
            }
        });

        // 1. Manejo de Pairing Code si está habilitado y no está registrado
        if (USE_PAIRING_CODE && !sock.authState.creds.registered) {
            botStatus = 'pairing_code_ready';
            const cleanPhone = (PHONE_NUMBER || '').replace(/[^0-9]/g, '');

            if (cleanPhone) {
                setTimeout(async () => {
                    try {
                        console.log(`\n⏳ Solicitando código de vinculación para el número: +${cleanPhone}...`);
                        const code = await sock.requestPairingCode(cleanPhone);
                        latestPairingCode = code;
                        console.log('\n=============================================================');
                        console.log('🔑 CÓDIGO DE VINCULACIÓN DE WHATSAPP (SIN CÓDIGO QR):');
                        console.log(`\n       👉  [ ${code} ]  👈\n`);
                        console.log('=============================================================\n');
                    } catch (err) {
                        console.error('❌ Error al solicitar el código de vinculación:', redactSensitiveData(err.message));
                    }
                }, 3000);
            } else {
                console.log('💡 [Aviso Pairing Code] Para usar código de vinculación telefónica, añade PHONE_NUMBER=57300... en .env o Render.');
            }
        }

        // 2. Manejo de Eventos de Conexión y QR
        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                latestQr = qr;
                botStatus = 'qr_ready';
                console.log('\n=============================================================');
                console.log('📱 CÓDIGO QR LISTO PARA ESCANEAR CON WHATSAPP');
                console.log('   (WhatsApp > Ajustes / Menú > Dispositivos vinculados > Vincular un dispositivo)');
                console.log('   También disponible visualmente en tu panel web: /qr');
                console.log('=============================================================\n');
                // En Render el QR llenaba los logs y ocultaba los errores: allí se usa el panel /qr
                if (!process.env.RENDER) {
                    try {
                        qrcode.generate(qr, { small: true });
                    } catch (e) {}
                }
                console.log('=============================================================\n');
            }

            if (connection === 'close') {
                cleanupSocket(sock);
                if (activeSocket === sock) {
                    activeSocket = null;
                }

                if (isShuttingDown) {
                    console.log('[WhatsApp] Cierre por apagado seguro del proceso. No se programa reconexión.');
                    botStatus = 'disconnected';
                    return;
                }

                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const isLoggedOut = statusCode === DisconnectReason.loggedOut;

                console.log(`⚠️ Conexión de WhatsApp cerrada. Código de estado: ${statusCode}. Reconectando: ${!isLoggedOut}`);
                botStatus = 'disconnected';
                latestQr = null;
                latestPairingCode = null;

                if (reconnectTimeout) {
                    clearTimeout(reconnectTimeout);
                    reconnectTimeout = null;
                }

                // Espera creciente ante caídas o sesiones en conflicto (p. ej. durante un despliegue)
                const isLinked = Boolean(sock.authState?.creds?.me?.id);
                const reconnectDelay = isLinked
                    ? Math.min(RECONNECT_BASE_MS * 2 ** reconnectAttempts, RECONNECT_MAX_MS)
                    : RECONNECT_BASE_MS;
                reconnectAttempts += 1;

                if (statusCode === 515) {
                    console.log('🔄 [WhatsApp 515] Reinicio requerido tras sincronización inicial de QR. Reconectando limpiamente en 2s...');
                    reconnectTimeout = setTimeout(() => {
                        startWhatsAppClient();
                    }, 2000);
                    return;
                }

                if (isLoggedOut) {
                    sessionLinked = false;
                    console.log('🗑️ Sesión cerrada o invalidada (Logout 401). Limpiando credenciales para generar nuevo QR...');
                    savedContactsSet.clear();
                    hasBootstrappedSavedContacts = false;
                    try {
                        fs.rmSync(AUTH_FOLDER_PATH, { recursive: true, force: true });
                        console.log('✅ Carpeta de autenticación eliminada exitosamente.');
                    } catch (err) {
                        console.warn('⚠️ No se pudo eliminar la carpeta de autenticación:', err.message);
                    }

                    await sessionStore.clear().catch(err =>
                        console.warn('⚠️ [Sesión] No se pudo borrar la copia:', redactSensitiveData(err.message)));

                    reconnectTimeout = setTimeout(() => {
                        console.log('🔄 Reiniciando Baileys para generar nuevo código QR limpio...');
                        startWhatsAppClient();
                    }, 2500);
                    return;
                }

                reconnectTimeout = setTimeout(() => {
                    startWhatsAppClient();
                }, reconnectDelay);
            } else if (connection === 'open') {
                console.log('\n=============================================================');
                console.log('✅ ¡CONEXIÓN EXITOSA CON WHATSAPP!');
                console.log('📌 Bot de Contaduría Pública activo y listo para atender mensajes.');
                console.log('=============================================================\n');
                botStatus = 'ready';
                sessionLinked = true;
                connectionOpenedAt = Date.now();
                contactsSyncRetries = 0;
                reconnectAttempts = 0;
                latestQr = null;
                latestPairingCode = null;

                // Sincronizar contactos agregados de la contadora en segundo plano tras abrir conexión
                setTimeout(() => {
                    syncSavedContactsFromAppState(sock).catch(() => {});
                }, 2500);
            }
        });

        // 3. Manejo de Mensajes Entrantes y Propios
        sock.ev.on('messages.upsert', async (chatUpdate) => {
            try {
                if (!Array.isArray(chatUpdate?.messages)) return;

                // Guardar siempre mensajes propios en caché para soporte de reintentos Signal (`getMessage`)
                for (const m of chatUpdate.messages) {
                    if (m?.key?.fromMe && m?.key?.id && m?.message) {
                        cacheSentMessage(m.key.id, m.message);
                    }
                }

                const isLive = chatUpdate.type === 'notify';

                for (const msg of chatUpdate.messages) {
                    if (!msg || !msg.message) continue;
                    // Los mensajes diferidos solo interesan si los escribió la contadora (para no interrumpir su chat)
                    if (!isLive && !msg.key?.fromMe) continue;

                    const messageId = msg.key?.id;
                    const remoteJid = msg.key?.remoteJid;
                    if (!remoteJid || !messageId) continue;

                    // Ignorar grupos (@g.us), canales (@newsletter) y estados (status@broadcast)
                    if (remoteJid.endsWith('@g.us') || remoteJid.endsWith('@newsletter') || remoteJid === 'status@broadcast') {
                        continue;
                    }

                    // Ignorar mensajes del chat privado con uno mismo ("Tú" / Note to Self)
                    const myJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
                    const myLid = sock.authState?.creds?.me?.lid ? normalizeAnyJid(sock.authState.creds.me.lid) : null;
                    if (myJid && (remoteJid === myJid || remoteJid.startsWith(myJid.split('@')[0]))) continue;
                    if (myLid && (remoteJid === myLid || remoteJid.startsWith(myLid.split('@')[0]))) continue;

                    const canonicalId = getCanonicalChatId(remoteJid, msg.key);

                    // DETECCIÓN DE INTERVENCIÓN MANUAL DE LA CONTADORA:
                    // Si el mensaje fue enviado desde el celular/WhatsApp Web de Olga (fromMe = true y NO lo envió el bot)
                    if (msg.key?.fromMe) {
                        const isProtocol = Boolean(msg.message?.protocolMessage || msg.message?.reactionMessage);
                        if (!isProtocol && !botSentMessageIds.has(messageId)) {
                            const ownMessage = msg.message?.ephemeralMessage?.message || msg.message;
                            const manualText = (ownMessage?.conversation || ownMessage?.extendedTextMessage?.text || '').trim();
                            const sentAtMs = Number(msg.messageTimestamp) * 1000 || Date.now();
                            adoptLinkedMute(canonicalId);
                            if (manualText === '/reactivar') {
                                mutedChats.delete(canonicalId);
                                console.log(`✅ [Reactivación Manual] Estrella reactivada para ${canonicalId}.`);
                            } else {
                                cancelUserTimers(canonicalId);
                                muteChat(canonicalId, MANUAL_MUTE_DURATION_MS - (Date.now() - sentAtMs));
                                console.log(`👩‍💼 [Intervención Manual] La contadora respondió directamente en ${canonicalId}. Bot silenciado en este chat.`);
                            }
                        }
                        continue;
                    }

                    // Evitar procesar el mismo mensaje dos veces
                    if (processedMessageIds.has(messageId)) continue;
                    processedMessageIds.add(messageId);
                    pruneSet(processedMessageIds, 400);

                    // Filtro de antigüedad seguro (descartar mensajes rezagados con más de 3 minutos)
                    const nowSec = Math.floor(Date.now() / 1000);
                    const rawTimestamp = msg.messageTimestamp;
                    const msgTime = typeof rawTimestamp === 'object' && rawTimestamp !== null
                        ? (rawTimestamp.low || Number(rawTimestamp))
                        : Number(rawTimestamp);
                    if (msgTime > 0 && (nowSec - msgTime) > 180) {
                        console.log(`⏳ Ignorando mensaje antiguo de hace ${nowSec - msgTime}s.`);
                        continue;
                    }

                    // Desenvolver mensajes efímeros / temporales
                    const actualMessage = msg.message?.ephemeralMessage?.message ||
                                          msg.message?.viewOnceMessage?.message ||
                                          msg.message?.viewOnceMessageV2?.message ||
                                          msg.message?.documentWithCaptionMessage?.message ||
                                          msg.message;

                    // Ignorar mensajes de protocolo interno o reacciones
                    if (actualMessage?.protocolMessage || actualMessage?.reactionMessage || actualMessage?.pollUpdateMessage) {
                        continue;
                    }

                    // Ignorar stickers siempre
                    if (actualMessage?.stickerMessage) {
                        continue;
                    }

                    const pushName = msg.pushName || 'Cliente';
                    const contactIsSaved = isSavedContact(remoteJid, msg.key);
                    const scheduleStatus = scheduleGuard.isWithinOperatingHours();

                    // =========================================================================
                    // REGLA CLAVE 1: CONTACTOS YA AGREGADOS POR LA CONTADORA
                    // - En horario laboral: El bot NO responde absolutamente nada.
                    // - Fuera de horario laboral: SOLO envía el aviso de horario (con cooldown) y NO interactúa con IA.
                    // =========================================================================
                    if (contactIsSaved) {
                        if (scheduleStatus.isOpen) {
                            console.log(`📒 [Contacto Agregado - En Horario] ${pushName} (${canonicalId}) está en los contactos de la contadora. El bot no interviene.`);
                            continue;
                        }

                        // Fuera de horario laboral: enviar únicamente el aviso de horario de atención (respetando cooldown)
                        if (shouldSendOffHoursNotice(canonicalId)) {
                            console.log(`⏰ [Contacto Agregado - Fuera de Horario] Enviando únicamente aviso de horario a ${pushName} (${canonicalId})...`);
                            await sendOffHoursNotice(canonicalId, remoteJid);
                        } else {
                            console.log(`⏰ [Contacto Agregado - Fuera de Horario] Sin aviso para ${pushName}: ya se envió hace poco o la contadora está atendiendo el chat.`);
                        }
                        continue;
                    }

                    // =========================================================================
                    // REGLA CLAVE 2: NÚMEROS DESCONOCIDOS (NO AGREGADOS POR LA CONTADORA)
                    // Estrella interactúa con el prospecto y recopila sus datos para la contadora.
                    // =========================================================================
                    const messageContent =
                        actualMessage?.conversation ||
                        actualMessage?.extendedTextMessage?.text ||
                        actualMessage?.imageMessage?.caption ||
                        actualMessage?.videoMessage?.caption ||
                        actualMessage?.documentMessage?.caption ||
                        actualMessage?.buttonsResponseMessage?.selectedButtonId ||
                        actualMessage?.listResponseMessage?.singleSelectReply?.selectedRowId ||
                        actualMessage?.templateButtonReplyMessage?.selectedId ||
                        '';

                    // Ignorar multimedia sin texto o ubicaciones/contactos sueltos
                    const isMediaWithoutText = !messageContent && (
                        !!actualMessage?.audioMessage ||
                        !!actualMessage?.imageMessage ||
                        !!actualMessage?.videoMessage ||
                        !!actualMessage?.documentMessage ||
                        !!actualMessage?.contactMessage ||
                        !!actualMessage?.locationMessage ||
                        !!actualMessage?.ptvMessage
                    );
                    if (isMediaWithoutText) {
                        console.log(`📎 [Multimedia Sin Texto Ignorada] Mensaje sin texto de ${pushName}. Omitiendo.`);
                        continue;
                    }

                    const text = sanitizeInput(messageContent, 1000);
                    if (!text || text.trim().length === 0 || isPureEmoji(text)) {
                        continue;
                    }

                    console.log(`\n📩 [Desconocido] Mensaje recibido de ${pushName} (${canonicalId}), ${text.length} caracteres`);

                    // Si el chat fue transferido a la contadora o ella intervino manualmente, no responder
                    if (isChatMuted(canonicalId)) {
                        console.log(`⏳ Chat con ${pushName} (${canonicalId}) está en atención manual de la contadora.`);
                        continue;
                    }

                    // Si el desconocido volvió a escribir, reiniciar su temporizador de inactividad de resumen
                    if (inactivityTimers.has(canonicalId)) {
                        clearTimeout(inactivityTimers.get(canonicalId));
                        inactivityTimers.delete(canonicalId);
                    }

                    // Si es fuera de horario y es el primer mensaje del desconocido, enviar aviso de horario
                    // (si ya conversa con Estrella no se interrumpe: ella conoce el estado actual de la oficina)
                    const needsNotice = !geminiService.hasActiveSession(canonicalId) && shouldSendOffHoursNotice(canonicalId);
                    const offHoursReply = needsNotice ? await sendOffHoursNotice(canonicalId, remoteJid) : null;
                    // Si el aviso no salió (p. ej. la oficina abrió mientras esperaba), el mensaje sigue su curso normal
                    if (offHoursReply) {
                        console.log(`⏰ [Desconocido - Fuera de Horario] Aviso de horario enviado a ${pushName}.`);
                        geminiService.recordManualTurn(canonicalId, text, offHoursReply);

                        // Si ya dejó sus datos completos en ese primer mensaje y no escribe más, enviar resumen a "Tú" tras 3 min
                        const timer = setTimeout(async () => {
                            try {
                                inactivityTimers.delete(canonicalId);
                                await sendLeadSummaryToSelf(canonicalId, pushName, 'Escribió fuera de horario laboral');
                            } catch (e) {}
                        }, 180000);
                        if (timer.unref) timer.unref();
                        inactivityTimers.set(canonicalId, timer);
                        pruneMap(inactivityTimers, 200);
                        continue;
                    }

                    // Encolar mensaje con debounce por usuario para consolidar ráfagas y responder con precisión
                    enqueueUnknownContactMessage({
                        canonicalId,
                        remoteJid,
                        pushName,
                        msgKey: msg.key,
                        text
                    });
                }
            } catch (upsertErr) {
                console.error('🛡️ [Error controlado en messages.upsert]:', redactSensitiveData(upsertErr.message));
            }
        });

    } catch (criticalErr) {
        console.error('❌ Error crítico al inicializar Baileys:', redactSensitiveData(criticalErr.message));
        botStatus = 'disconnected';
        if (reconnectTimeout) {
            clearTimeout(reconnectTimeout);
        }
        reconnectTimeout = setTimeout(() => {
            startWhatsAppClient();
        }, 8000);
    } finally {
        isConnecting = false;
    }
}

export async function stopWhatsAppClient() {
    console.log('[WhatsApp] Cerrando conexión de WhatsApp de forma segura...');
    isShuttingDown = true;
    if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
    }
    for (const timer of inactivityTimers.values()) {
        clearTimeout(timer);
    }
    inactivityTimers.clear();
    for (const batch of pendingUserBatches.values()) {
        clearTimeout(batch.timer);
    }
    pendingUserBatches.clear();
    if (activeSocket) {
        cleanupSocket(activeSocket);
        activeSocket = null;
    }
    await sessionStore.flush().catch(() => {});
}

export function isSessionLinked() {
    return sessionLinked;
}

export function setSessionLinkedForTest(value) {
    sessionLinked = value;
}

export function getBotStatus() {
    return botStatus;
}

export function getLatestQr() {
    return latestQr;
}

export function getLatestPairingCode() {
    return latestPairingCode;
}

// Permite reiniciar manualmente la sesión y forzar un nuevo código QR limpio
export async function resetWhatsAppSession() {
    console.log('🔄 [Reset Manual] Limpiando credenciales y reiniciando sesión...');
    if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
    }
    if (activeSocket) {
        cleanupSocket(activeSocket);
        activeSocket = null;
    }

    savedContactsSet.clear();
    hasBootstrappedSavedContacts = false;
    sentMessagesCache.clear();
    msgRetryCounterCache.flushAll();
    userDevicesCache.flushAll();

    try {
        fs.rmSync(AUTH_FOLDER_PATH, { recursive: true, force: true });
        console.log('✅ Carpeta de credenciales limpiada correctamente.');
    } catch (e) {}
    await sessionStore.clear().catch(err =>
        console.warn('⚠️ [Sesión] No se pudo borrar la copia:', redactSensitiveData(err.message)));

    botStatus = 'initializing';
    latestQr = null;
    latestPairingCode = null;

    setTimeout(() => {
        startWhatsAppClient();
    }, 2000);
}
