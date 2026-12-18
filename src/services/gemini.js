import fs from 'fs';
import { GoogleGenerativeAI, SchemaType } from '@google/generative-ai';
import Bottleneck from 'bottleneck';
import { GEMINI_API_KEY, IS_CONFIGURED, GEMINI_MODEL, CONTEXT_FILE_PATH } from '../config/index.js';
import { sanitizeInput, redactSensitiveData, resolveWhatsAppContact } from '../utils/security.js';
import { scheduleGuard } from '../utils/hours.js';

// Limitadores separados para evitar que los resúmenes en segundo plano bloqueen las respuestas en vivo
const chatLimiter = new Bottleneck({
    minTime: 1200,
    maxConcurrent: 2
});

const summaryLimiter = new Bottleneck({
    minTime: 2500,
    maxConcurrent: 1
});

// Tiempo máximo de inactividad antes de reiniciar el contexto de conversación (45 minutos)
const SESSION_TTL_MS = 45 * 60 * 1000;
// Límite máximo de tiempo de espera por petición a la API de Gemini (18 segundos)
const API_TIMEOUT_MS = 18000;

function withTimeout(promise, timeoutMs = API_TIMEOUT_MS) {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`Timeout de ${timeoutMs}ms excedido en llamada a Gemini`));
        }, timeoutMs);
        if (timer.unref) timer.unref();
    });
    return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

/**
 * Construye un arreglo `contents` estrictamente válido para Gemini (alternando 'user' y 'model',
 * comenzando siempre en 'user') a partir del historial limpio de un único usuario.
 */
export function buildGeminiContents(history, maxMessages = 12) {
    if (!Array.isArray(history) || history.length === 0) return [];

    const recent = history.slice(-maxMessages);
    const contents = [];

    for (const item of recent) {
        if (!item || typeof item.content !== 'string' || !item.content.trim()) continue;
        const role = item.role === 'user' ? 'user' : 'model';
        const text = item.content.trim();

        // Gemini exige que el primer turno sea siempre 'user'
        if (contents.length === 0 && role !== 'user') {
            continue;
        }

        // Si hay dos mensajes seguidos del mismo rol, consolidarlos en un mismo turno para no romper la alternancia
        const prev = contents[contents.length - 1];
        if (prev && prev.role === role) {
            prev.parts[0].text += `\n${text}`;
        } else {
            contents.push({
                role,
                parts: [{ text }]
            });
        }
    }

    return contents;
}

class GeminiService {
    constructor() {
        this.apiKey = GEMINI_API_KEY;
        this.modelName = GEMINI_MODEL;
        this.systemInstruction = this.loadSystemContext();
        this.userSessions = new Map(); // senderId -> { lastInteraction, history }
        this.senderLocks = new Map();  // senderId -> Promise (cola secuencial por usuario)
        this.genAI = null;

        if (IS_CONFIGURED) {
            try {
                this.genAI = new GoogleGenerativeAI(this.apiKey);
            } catch (err) {
                console.error("[Gemini Init Error]:", redactSensitiveData(err));
            }
        }
    }

    loadSystemContext() {
        try {
            if (fs.existsSync(CONTEXT_FILE_PATH)) {
                return fs.readFileSync(CONTEXT_FILE_PATH, 'utf8');
            }
        } catch (error) {
            console.warn('⚠️ No se pudo leer accounting_services_context.md:', error.message);
        }

        return `Eres Estrella, la asistente virtual oficial de la contadora Olga Garcés en Colombia.
Tu objetivo es atender a los clientes con profesionalismo, limitándote ÚNICA Y EXCLUSIVAMENTE a las leyes fiscales y normativas de Colombia (DIAN, Estatuto Tributario).
REGLA DE SALUDO Y ASESORÍA: Cuando un cliente salude o pida asesoría, ofrece los servicios simplificados (Declaración de Renta, Información Exógena, Saldos a Favor DIAN, Revisoría Fiscal / Auditoría y Asesorías Tributarias), pregunta si requiere alguno de estos, y solicita: nombre completo, número de teléfono, cédula o NIT, pidiéndole que escriba todo en un solo mensaje.
REGLA DE SARCASMO O MENSAJES FUERA DE TEMA: Si el cliente escribe sarcasmo, bromas o nada referente a una asesoría contable ni a solicitar a la contadora, NO des explicaciones extensas ni sigas el juego. Responde ÚNICAMENTE un mensaje pequeño: "No he entendido lo que querías decir. ¿Podrías indicarme qué necesitas con respecto a los servicios contables que ofrecemos?".
REGLA DE BREVEDAD ABSOLUTA: Mantén tus respuestas SIEMPRE CORTAS (máximo 2 a 3 líneas de texto / 1 a 2 oraciones). Sé directa, ágil y concisa. En WhatsApp la gente no lee textos largos.
PROHIBICIÓN TOTAL DE VOCABULARIO: ESTÁ TOTALMENTE PROHIBIDO usar las palabras "velación" o "velar" (suenan a funeraria). Para Revisoría Fiscal y Auditoría usa exclusivamente: "auditoría", "control interno" o "dictamen".
UN MENSAJE POR TURNO: Envía únicamente un solo mensaje puntual por turno.
REGLA DE MENSAJE ININTELIGIBLE: Si el mensaje contiene una sola letra, texto incomprensible o sin sentido, responde estrictamente: "No he entendido tu mensaje. ¿Deseas que te comunique directamente con la contadora Olga Garcés?".
CERO ACOSO: Si el cliente no solicita contacto o deja de responder, no le envíes mensajes adicionales no solicitados.
No brindes asesoría sobre leyes de otros países y si el cliente solicita hablar con Olga Garcés, haz la transferencia.`;
    }

    getTools() {
        return [
            {
                functionDeclarations: [
                    {
                        name: "transfer_to_human",
                        description: "Ejecuta esta función ÚNICAMENTE cuando el usuario solicita explícitamente hablar con un humano, asesor, contadora o dueña, o si hace una consulta muy compleja que requiere atención humana directa.",
                        parameters: {
                            type: SchemaType.OBJECT,
                            properties: {
                                reason: {
                                    type: SchemaType.STRING,
                                    description: "La razón por la cual el usuario requiere hablar con la contadora."
                                }
                            },
                            required: ["reason"]
                        }
                    }
                ]
            }
        ];
    }

    pruneExpiredSessions() {
        const now = Date.now();
        for (const [key, session] of this.userSessions.entries()) {
            if (!session || (now - session.lastInteraction) > SESSION_TTL_MS) {
                this.userSessions.delete(key);
                this.senderLocks.delete(key);
            }
        }
        // Límite estricto de memoria si hay más de 150 sesiones simultáneas activas
        if (this.userSessions.size > 150) {
            const oldestKeys = Array.from(this.userSessions.keys()).slice(0, 40);
            for (const key of oldestKeys) {
                this.userSessions.delete(key);
                this.senderLocks.delete(key);
            }
        }
    }

    getChatSession(senderId) {
        if (!this.genAI && IS_CONFIGURED) {
            this.genAI = new GoogleGenerativeAI(this.apiKey);
        }

        if (!this.genAI) {
            throw new Error('Falta configurar GEMINI_API_KEY en las variables de entorno');
        }

        this.pruneExpiredSessions();

        const now = Date.now();
        const existing = this.userSessions.get(senderId);

        // Si no existe sesión o estuvo inactiva más de 45 minutos, iniciar historial limpio
        if (!existing || (now - existing.lastInteraction) > SESSION_TTL_MS) {
            this.userSessions.set(senderId, {
                lastInteraction: now,
                history: []
            });
        }

        const sessionData = this.userSessions.get(senderId);
        if (!Array.isArray(sessionData.history)) {
            sessionData.history = [];
        }
        sessionData.lastInteraction = now;
        return sessionData;
    }

    /** Indica si hay una conversación vigente con esta persona. */
    hasActiveSession(senderId) {
        const session = this.userSessions.get(senderId);
        return Boolean(session?.history?.length) && (Date.now() - session.lastInteraction) <= SESSION_TTL_MS;
    }

    recordManualTurn(senderId, userText, assistantText) {
        try {
            const sessionData = this.getChatSession(senderId);
            const now = Date.now();
            if (userText) {
                sessionData.history.push({ role: 'user', content: userText, timestamp: now });
            }
            if (assistantText) {
                sessionData.history.push({ role: 'assistant', content: assistantText, timestamp: now });
            }
            if (sessionData.history.length > 20) {
                sessionData.history = sessionData.history.slice(-20);
            }
        } catch (e) {}
    }

    sanitizeVocabulary(text) {
        if (!text) return '';
        return text
            .replace(/\bvelaci[oó]n\b/gi, 'auditoría')
            .replace(/\bvelaciones\b/gi, 'auditorías')
            .replace(/\bvelar\b/gi, 'supervisar el cumplimiento');
    }

    /**
     * Ejecuta una tarea de forma estrictamente secuencial para un mismo `senderId`,
     * evitando condiciones de carrera cuando una misma persona envía varios mensajes seguidos,
     * sin bloquear a otros usuarios distintos.
     */
    async runExclusiveForSender(senderId, taskFn) {
        const previousLock = this.senderLocks.get(senderId) || Promise.resolve();
        const currentPromise = previousLock
            .catch(() => {})
            .then(() => taskFn());

        this.senderLocks.set(senderId, currentPromise);
        try {
            return await currentPromise;
        } finally {
            if (this.senderLocks.get(senderId) === currentPromise) {
                this.senderLocks.delete(senderId);
            }
        }
    }

    async generateResponse(senderId, rawMessage) {
        return this.runExclusiveForSender(senderId, () => this._generateResponseInternal(senderId, rawMessage));
    }

    async _generateResponseInternal(senderId, rawMessage) {
        if (!IS_CONFIGURED) {
            return {
                text: "Hola, nuestro sistema se encuentra en mantenimiento temporal. En breve la contadora se pondrá en contacto contigo.",
                handoff: true
            };
        }

        const message = sanitizeInput(rawMessage, 1000);
        if (!message) {
            return {
                text: "¿En qué trámite contable o tributario te puedo colaborar?",
                handoff: false
            };
        }

        const sessionData = this.getChatSession(senderId);

        // Revisar último mensaje del asistente ANTES de agregar el nuevo mensaje del usuario
        const lastAssistantMsg = sessionData.history.slice().reverse().find(m => m.role === 'assistant')?.content || '';

        sessionData.history.push({ role: 'user', content: message, timestamp: Date.now() });
        if (sessionData.history.length > 20) {
            sessionData.history = sessionData.history.slice(-20);
        }

        // Verificación heurística de solicitud o confirmación de comunicación con la contadora
        const lowerMsg = message.toLowerCase().trim();
        const humanKeywords = [
            'hablar con la contadora', 'comunicar con la contadora', 'comunicarme con la contadora',
            'hablar con un asesor', 'hablar con persona', 'asesor humano', 'hablar con alguien',
            'con olga', 'comunícame con la contadora', 'comunicame con la contadora',
            'comunícame con olga', 'quiero hablar con olga', 'quiero hablar con la contadora'
        ];

        const affirmativeResponses = ['si', 'sí', 'por favor', 'si por favor', 'sí por favor', 'claro', 'si claro', 'sí claro', 'comunícame', 'comunicame', 'quiero hablar con ella'];
        const isAffirmative = affirmativeResponses.includes(lowerMsg);
        const askedForTransfer = lastAssistantMsg.toLowerCase().includes('comunique directamente con la contadora') ||
                                 lastAssistantMsg.toLowerCase().includes('se comunique contigo');

        if ((isAffirmative && askedForTransfer) || humanKeywords.some(kw => lowerMsg.includes(kw))) {
            const handoffReply = "Entendido, le notificaré de inmediato a la contadora Olga Garcés para que se comunique contigo por este medio. ¡Muchas gracias!";
            sessionData.history.push({ role: 'assistant', content: handoffReply, timestamp: Date.now() });
            return {
                text: handoffReply,
                handoff: true
            };
        }

        // Construir contexto limpio y aislado exclusivamente para este usuario
        const contents = buildGeminiContents(sessionData.history, 12);
        const modelCandidates = Array.from(new Set([
            this.modelName,
            'gemini-3.5-flash-lite',
            'gemini-3.5-flash',
            'gemini-3.1-flash-lite'
        ]));

        for (let idx = 0; idx < modelCandidates.length; idx++) {
            const candidateModel = modelCandidates[idx];
            try {
                if (idx > 0) {
                    console.log(`🔄 [Gemini] Reintentando con modelo de respaldo con contexto íntegro: ${candidateModel}...`);
                }

                const model = this.genAI.getGenerativeModel({
                    model: candidateModel,
                    systemInstruction: this.systemInstruction + scheduleGuard.getLiveStatusPrompt(),
                    tools: idx === 0 ? this.getTools() : undefined,
                    generationConfig: {
                        temperature: 0.4,
                        maxOutputTokens: 240
                    }
                });

                const result = await chatLimiter.schedule(() =>
                    withTimeout(model.generateContent({ contents }), API_TIMEOUT_MS)
                );

                if (!result || !result.response) continue;

                // Verificar si el modelo invocó la herramienta 'transfer_to_human'
                let functionCalls = null;
                try {
                    functionCalls = typeof result.response.functionCalls === 'function' ? result.response.functionCalls() : null;
                } catch (e) {}

                if (functionCalls && Array.isArray(functionCalls) && functionCalls.length > 0) {
                    const call = functionCalls.find(fc => fc && fc.name === "transfer_to_human");
                    if (call) {
                        const transferReply = "Entendido, le notificaré a la contadora Olga Garcés para que revise tu caso y te responda por este mismo medio.";
                        sessionData.history.push({ role: 'assistant', content: transferReply, timestamp: Date.now() });
                        return {
                            text: transferReply,
                            handoff: true
                        };
                    }
                }

                const rawText = result.response.text();
                let cleanResponse = this.sanitizeVocabulary(rawText ? rawText.trim() : '');
                if (!cleanResponse) {
                    cleanResponse = "¿Podrías indicarme qué necesitas con respecto a los servicios contables que ofrecemos?";
                }

                sessionData.history.push({ role: 'assistant', content: cleanResponse, timestamp: Date.now() });
                return {
                    text: cleanResponse,
                    handoff: false
                };
            } catch (error) {
                console.warn(`⚠️ [Gemini] Fallo en modelo ${candidateModel}:`, redactSensitiveData(error.message));
            }
        }

        // Si todos los modelos fallaron temporalmente, retirar el mensaje sin respuesta para no desalinear el historial
        if (sessionData.history.length > 0 && sessionData.history[sessionData.history.length - 1].role === 'user') {
            sessionData.history.pop();
        }

        return {
            text: "Hola, en este momento tuvimos una pequeña intermitencia técnica. ¿Deseas que te comunique directamente con la contadora Olga Garcés?",
            handoff: false
        };
    }

    getMessageCount(senderId) {
        const session = this.userSessions.get(senderId);
        return session?.history ? session.history.length : 0;
    }

    async generateLeadSummary(senderId, pushName, statusReason, lidMap = null) {
        if (!IS_CONFIGURED || !this.genAI) return null;

        const session = this.userSessions.get(senderId);
        if (!session || !session.history || session.history.length === 0) {
            return null;
        }

        // Instantánea inmutable del historial para evitar interferencias
        const historySnapshot = [...session.history];
        const formattedHistory = historySnapshot
            .map(m => `${m.role === 'user' ? 'Cliente' : 'Estrella'}: ${m.content}`)
            .join('\n');

        const resolvedContact = resolveWhatsAppContact(senderId, pushName, historySnapshot, lidMap);
        const phoneDisplay = resolvedContact.display;

        const prompt = `Actúa como la secretaria ejecutiva Estrella para la contadora pública Olga Garcés en Colombia.
Analiza la siguiente conversación sostenida con un cliente en WhatsApp:

DATOS TÉCNICOS:
- Nombre visible WhatsApp: "${pushName || 'No identificado'}"
- Identificador/JID: "${senderId}"
- Contacto WhatsApp: ${phoneDisplay}
- Situación de la interacción: "${statusReason}"

HISTORIAL DE LA CONVERSACIÓN:
${formattedHistory}

INSTRUCCIONES CLAVE:
1. Determina si el cliente ha aportado información contable/tributaria real o un caso concreto (por ejemplo: su nombre, cédula o NIT, número de teléfono, trámite que necesita resolver como renta, exógena, saldos a favor, auditoría/revisoría fiscal, o consulta tributaria concreta).
2. Si el cliente ÚNICAMENTE saludó (ej: "hola", "buen día"), envió mensajes vacíos o pruebas, o la conversación no contiene datos contables ni caso que atender, responde ÚNICA Y EXCLUSIVAMENTE con la palabra: NO_LEAD
3. NUNCA USES LA PALABRA "VELACIÓN" NI "VELAR" (suena a funeraria). Para Revisoría Fiscal usa "auditoría", "dictamen" o "control interno".
4. Si el cliente SÍ aportó información útil o planteó una situación contable, genera un reporte ejecutivo simplificado y conciso para Olga Garcés (que se enviará a su chat personal "Tú") con el siguiente formato exacto (únicamente nombre, teléfono y resumen de la asesoría):

📋 *RESUMEN DE ASESORÍA / CONTACTO*

👤 *Nombre:* [Nombre del cliente detectado en la conversación o nombre de WhatsApp]
📱 *Teléfono:* ${phoneDisplay}${resolvedContact.note ? `\n💡 *Nota:* ${resolvedContact.note}` : ''}
📝 *Resumen de la Asesoría:* [Resumen conciso y muy claro de 2 a 3 líneas de lo que habló, consultó o solicitó el cliente]

Recuerda: Si no hay información contable relevante, responde solo NO_LEAD sin ningún texto adicional.`;

        try {
            const modelCandidates = Array.from(new Set([
                this.modelName,
                'gemini-3.5-flash-lite',
                'gemini-3.5-flash',
                'gemini-3.1-flash-lite'
            ]));

            for (const candidate of modelCandidates) {
                try {
                    const m = this.genAI.getGenerativeModel({ model: candidate });
                    const res = await summaryLimiter.schedule(() =>
                        withTimeout(m.generateContent(prompt), API_TIMEOUT_MS)
                    );
                    let text = res?.response?.text()?.trim();
                    if (!text || text.includes('NO_LEAD')) {
                        return null;
                    }
                    return this.sanitizeVocabulary(text);
                } catch (e) {
                    console.warn(`[Lead Summary Fallback] Falló con ${candidate}:`, redactSensitiveData(e.message));
                }
            }
            return null;
        } catch (err) {
            console.error('❌ Error al generar resumen con Gemini:', redactSensitiveData(err.message));
            return null;
        }
    }

    resetSession(senderId) {
        this.userSessions.delete(senderId);
        this.senderLocks.delete(senderId);
    }
}

export const geminiService = new GeminiService();

// Función de compatibilidad simple
export async function getChatbotResponse(rawMessage, conversationHistory = [], senderId = 'default_user') {
    return await geminiService.generateResponse(senderId, rawMessage);
}
