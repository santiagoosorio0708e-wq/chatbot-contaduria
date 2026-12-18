import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import { sanitizeInput } from '../utils/security.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const rawApiKey = process.env.GEMINI_API_KEY ? process.env.GEMINI_API_KEY.trim() : '';
const isConfigured = Boolean(rawApiKey);

if (!isConfigured) {
    console.warn("[Config Advertencia] GEMINI_API_KEY no está definida en las variables de entorno.");
    console.warn("[Config Advertencia] El servidor HTTP continuará activo para permitir verificaciones de salud de Render.");
}

export const GEMINI_API_KEY = rawApiKey;
export const IS_CONFIGURED = isConfigured;
export const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
export const PORT = parseInt(process.env.PORT, 10) || 3000;
export const NODE_ENV = sanitizeInput(process.env.NODE_ENV || 'production', 30);
function resolveTimezone(value) {
    const candidate = (value || '').trim();
    if (!candidate) return 'America/Bogota';
    try {
        new Intl.DateTimeFormat('es-CO', { timeZone: candidate });
        return candidate;
    } catch {
        // Una zona inválida haría que el bot creyera estar siempre cerrado
        console.warn(`[Config Advertencia] TIMEZONE inválida ("${candidate}"). Usando America/Bogota.`);
        return 'America/Bogota';
    }
}

export const TIMEZONE = resolveTimezone(process.env.TIMEZONE);
// Horario opcional desde variables de entorno (tiene prioridad sobre config/schedule.json)
export const BUSINESS_HOURS_ENV = {
    morning: [process.env.BUSINESS_MORNING_START, process.env.BUSINESS_MORNING_END],
    afternoon: [process.env.BUSINESS_AFTERNOON_START, process.env.BUSINESS_AFTERNOON_END]
};
// Clave del panel web (/qr, /status, /reset). Si falta, se genera una al arrancar y se muestra en los logs.
export const PANEL_PASSWORD = (process.env.PANEL_PASSWORD || '').trim();
// Copia cifrada de la sesión de WhatsApp (opcional): evita repetir el QR cuando Render borra el disco
export const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim();
export const SUPABASE_SECRET_KEY = (process.env.SUPABASE_SECRET_KEY || '').trim();
export const USE_PAIRING_CODE = process.env.USE_PAIRING_CODE === 'true';
export const PHONE_NUMBER = (process.env.PHONE_NUMBER || '').replace(/[^0-9]/g, '');
const cooldownMinutes = parseInt(process.env.OFF_HOURS_COOLDOWN_MINUTES, 10);
export const OFF_HOURS_COOLDOWN_MINUTES = cooldownMinutes > 0 ? cooldownMinutes : 60;
export const ENABLE_SCHEDULE_RESTRICTION = process.env.ENABLE_SCHEDULE_RESTRICTION !== 'false';
export const AUTH_FOLDER_PATH = path.resolve(__dirname, '../../auth_info');
export const CONTEXT_FILE_PATH = path.resolve(__dirname, '../../config/accounting_services_context.md');
export const SCHEDULE_CONFIG_PATH = path.resolve(__dirname, '../../config/schedule.json');
