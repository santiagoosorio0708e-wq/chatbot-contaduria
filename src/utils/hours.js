import fs from 'fs';
import { DateTime } from 'luxon';
import { 
    SCHEDULE_CONFIG_PATH, 
    TIMEZONE, 
    ENABLE_SCHEDULE_RESTRICTION, 
    OFF_HOURS_COOLDOWN_MINUTES,
    BUSINESS_HOURS_ENV
} from '../config/index.js';
import { getColombianHoliday } from './holidays.js';

function parseMinutes(value) {
    const match = /^["']?([01]?\d|2[0-3]):([0-5]\d)["']?$/.exec((value || '').trim());
    return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function toHHmm(minutes) {
    return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function to12h(hhmm) {
    const minutes = parseMinutes(hhmm);
    const hour = Math.floor(minutes / 60);
    return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}

/**
 * Construye los rangos a partir de BUSINESS_*. Devuelve null si no están definidos o si son inválidos,
 * para no dejar al bot con un horario a medias.
 */
export function buildRangesFromEnv(env) {
    const values = [...env.morning, ...env.afternoon];
    if (values.every(v => !v)) return null;

    const minutes = values.map(parseMinutes);
    const [ms, me, as, ae] = minutes;
    const valid = minutes.length === 4 && minutes.every(v => v !== null) && ms < me && me <= as && as < ae;
    if (!valid) {
        console.warn('⚠️ [Horario] Variables BUSINESS_* incompletas o inválidas. Se usa config/schedule.json.');
        return null;
    }
    return [{ start: toHHmm(ms), end: toHHmm(me) }, { start: toHHmm(as), end: toHHmm(ae) }];
}

class ScheduleGuard {
    constructor() {
        this.config = this.loadConfig();
        const envRanges = buildRangesFromEnv(BUSINESS_HOURS_ENV);
        if (envRanges) {
            for (const day of Object.values(this.config.weeklySchedule || {})) {
                if (day.isOpen) day.ranges = envRanges;
            }
        }
        this.offHoursNotifiedUsers = new Map(); // senderId -> timestamp ms
    }

    loadConfig() {
        try {
            if (fs.existsSync(SCHEDULE_CONFIG_PATH)) {
                const data = fs.readFileSync(SCHEDULE_CONFIG_PATH, 'utf8');
                return JSON.parse(data);
            }
        } catch (error) {
            console.error('⚠️ Error al leer schedule.json, usando valores por defecto:', error.message);
        }

        return {
            timezone: 'America/Bogota',
            weeklySchedule: {
                monday: { name: 'Lunes', isOpen: true, ranges: [{ start: '08:30', end: '12:30' }, { start: '14:00', end: '18:00' }] },
                tuesday: { name: 'Martes', isOpen: true, ranges: [{ start: '08:30', end: '12:30' }, { start: '14:00', end: '18:00' }] },
                wednesday: { name: 'Miércoles', isOpen: true, ranges: [{ start: '08:30', end: '12:30' }, { start: '14:00', end: '18:00' }] },
                thursday: { name: 'Jueves', isOpen: true, ranges: [{ start: '08:30', end: '12:30' }, { start: '14:00', end: '18:00' }] },
                friday: { name: 'Viernes', isOpen: true, ranges: [{ start: '08:30', end: '12:30' }, { start: '14:00', end: '18:00' }] },
                saturday: { name: 'Sábado', isOpen: false, ranges: [] },
                sunday: { name: 'Domingo', isOpen: false, ranges: [] }
            },
            offHoursMessage: '¡Hola! Soy Estrella, la asistente virtual de Olga Garcés. En este momento nos encontramos fuera de nuestro horario de atención ({horario}).\n\nTan pronto iniciemos nuestra jornada laboral, con mucho gusto atenderemos y responderemos tu solicitud. ¡Gracias por escribirnos!'
        };
    }

    getTimezone() {
        return TIMEZONE || this.config.timezone || 'America/Bogota';
    }

    getNow(customDateTime = null) {
        const tz = this.getTimezone();
        if (customDateTime) {
            return DateTime.fromISO(customDateTime, { zone: tz });
        }
        return DateTime.now().setZone(tz);
    }

    getDayKey(weekdayNumber) {
        // luxon: 1 = Lunes, 7 = Domingo
        const daysMap = {
            1: 'monday',
            2: 'tuesday',
            3: 'wednesday',
            4: 'thursday',
            5: 'friday',
            6: 'saturday',
            7: 'sunday'
        };
        return daysMap[weekdayNumber] || 'monday';
    }

    isWithinOperatingHours(customDateTime = null) {
        if (!ENABLE_SCHEDULE_RESTRICTION) {
            return {
                isOpen: true,
                reason: 'Restricción de horario desactivada en variables de entorno'
            };
        }

        const now = this.getNow(customDateTime);
        const dayKey = this.getDayKey(now.weekday);
        const dayConfig = this.config.weeklySchedule?.[dayKey];

        if (!dayConfig || !dayConfig.isOpen) {
            return {
                isOpen: false,
                currentTime: now.toFormat('yyyy-MM-dd HH:mm:ss (cccc)'),
                timezone: this.getTimezone(),
                reason: `Cerrado el día ${dayConfig?.name || dayKey}`
            };
        }

        const holiday = this.config.closeOnHolidays !== false ? getColombianHoliday(now) : null;
        if (holiday) {
            return {
                isOpen: false,
                currentTime: now.toFormat('yyyy-MM-dd HH:mm:ss (cccc)'),
                timezone: this.getTimezone(),
                reason: `Festivo en Colombia: ${holiday}`
            };
        }

        const currentMinutes = now.hour * 60 + now.minute;

        for (const range of dayConfig.ranges || []) {
            const [startH, startM] = range.start.split(':').map(Number);
            const [endH, endM] = range.end.split(':').map(Number);

            const startMinutes = startH * 60 + startM;
            const endMinutes = endH * 60 + endM;

            if (currentMinutes >= startMinutes && currentMinutes <= endMinutes) {
                return {
                    isOpen: true,
                    currentTime: now.toFormat('yyyy-MM-dd HH:mm:ss (cccc)'),
                    timezone: this.getTimezone(),
                    activeRange: range
                };
            }
        }

        return {
            isOpen: false,
            currentTime: now.toFormat('yyyy-MM-dd HH:mm:ss (cccc)'),
            timezone: this.getTimezone(),
            reason: `Fuera del rango laboral del día ${dayConfig.name}`
        };
    }

    /** Horario vigente en texto, agrupando días seguidos con los mismos rangos. */
    describeSchedule() {
        const groups = [];
        for (let i = 1; i <= 7; i++) {
            const day = this.config.weeklySchedule?.[this.getDayKey(i)];
            if (!day?.isOpen || !day.ranges?.length) continue;
            const hours = day.ranges.map(r => `${to12h(r.start)} a ${to12h(r.end)}`).join(' y de ');
            const last = groups[groups.length - 1];
            if (last && last.hours === hours && last.lastIndex === i - 1) {
                last.to = day.name;
                last.lastIndex = i;
            } else {
                groups.push({ from: day.name, to: day.name, lastIndex: i, hours });
            }
        }
        return groups
            .map(g => `${g.from === g.to ? g.from : `${g.from} a ${g.to}`} de ${g.hours}`)
            .join('; ');
    }

    getOffHoursMessage() {
        return this.config.offHoursMessage.replace('{horario}', this.describeSchedule());
    }

    /** Estado actual de la oficina para la IA: sin esto el modelo adivina si está abierto o cerrado. */
    getLiveStatusPrompt(customDateTime = null) {
        const status = this.isWithinOperatingHours(customDateTime);
        const now = this.getNow(customDateTime).setLocale('es').toFormat("cccc d 'de' LLLL 'de' yyyy, h:mm a");
        const rule = status.isOpen
            ? 'La oficina está ABIERTA ahora mismo. PROHIBIDO decir que está cerrada, fuera de horario o que la contadora no está disponible, aunque mensajes anteriores de esta conversación lo digan.'
            : 'La oficina está CERRADA ahora mismo. Puedes seguir tomando los datos del cliente; aclara que la contadora responderá al iniciar la próxima jornada. No prometas atención inmediata.';
        const holidays = this.config.closeOnHolidays !== false ? ' Festivos: cerrado.' : '';
        return `\n\n---\n\n## ESTADO ACTUAL DE LA OFICINA (DATO EN TIEMPO REAL, PREVALECE SOBRE TODO LO ANTERIOR)\n- Fecha y hora en Colombia: ${now}\n- Horario: ${this.describeSchedule()}.${holidays}\n- ${rule}`;
    }

    /** Permite reintentar el aviso si el envío falló. */
    clearOffHoursNotification(senderId) {
        this.offHoursNotifiedUsers.delete(senderId);
    }

    shouldSendOffHoursNotification(senderId) {
        const cooldownMs = OFF_HOURS_COOLDOWN_MINUTES * 60 * 1000;
        const nowMs = Date.now();

        // Limpiar mapa si es muy grande
        if (this.offHoursNotifiedUsers.size > 200) {
            const oldestKeys = Array.from(this.offHoursNotifiedUsers.keys()).slice(0, 50);
            for (const k of oldestKeys) this.offHoursNotifiedUsers.delete(k);
        }

        const lastNotified = this.offHoursNotifiedUsers.get(senderId);

        if (!lastNotified || (nowMs - lastNotified) > cooldownMs) {
            this.offHoursNotifiedUsers.set(senderId, nowMs);
            return true;
        }

        return false;
    }
}

export const scheduleGuard = new ScheduleGuard();

// Función de compatibilidad simple
export function isWithinBusinessHours() {
    return scheduleGuard.isWithinOperatingHours().isOpen;
}
