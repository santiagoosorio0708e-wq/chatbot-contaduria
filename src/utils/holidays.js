import { DateTime } from 'luxon';

// [mes, día, nombre]
const FIXED = [
    [1, 1, 'Año Nuevo'], [5, 1, 'Día del Trabajo'], [7, 20, 'Independencia'],
    [8, 7, 'Batalla de Boyacá'], [12, 8, 'Inmaculada Concepción'], [12, 25, 'Navidad']
];
// Ley Emiliani: se trasladan al lunes siguiente
const MOVED_TO_MONDAY = [
    [1, 6, 'Reyes Magos'], [3, 19, 'San José'], [6, 29, 'San Pedro y San Pablo'], [8, 15, 'Asunción'],
    [10, 12, 'Día de la Raza'], [11, 1, 'Todos los Santos'], [11, 11, 'Independencia de Cartagena']
];
// Días respecto al Domingo de Pascua (los tres últimos ya caen en lunes)
const EASTER_BASED = [
    [-3, 'Jueves Santo'], [-2, 'Viernes Santo'], [43, 'Ascensión'], [64, 'Corpus Christi'], [71, 'Sagrado Corazón']
];

function easterSunday(year) {
    const a = year % 19, b = Math.floor(year / 100), c = year % 100;
    const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const n = h + l - 7 * m + 114;
    return DateTime.utc(year, Math.floor(n / 31), (n % 31) + 1);
}

const cache = new Map(); // año -> Map('yyyy-MM-dd' -> nombre)

function holidaysOf(year) {
    if (cache.has(year)) return cache.get(year);
    const days = new Map();
    for (const [month, day, name] of FIXED) days.set(DateTime.utc(year, month, day).toISODate(), name);
    for (const [month, day, name] of MOVED_TO_MONDAY) {
        const date = DateTime.utc(year, month, day);
        days.set(date.plus({ days: (8 - date.weekday) % 7 }).toISODate(), name);
    }
    const easter = easterSunday(year);
    for (const [offset, name] of EASTER_BASED) days.set(easter.plus({ days: offset }).toISODate(), name);
    cache.set(year, days);
    return days;
}

/** Nombre del festivo colombiano en la fecha local de `dateTime`, o null. */
export function getColombianHoliday(dateTime) {
    return holidaysOf(dateTime.year).get(dateTime.toISODate()) || null;
}
