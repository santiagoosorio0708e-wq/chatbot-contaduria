import assert from 'assert';
import { scheduleGuard, buildRangesFromEnv } from './src/utils/hours.js';
import {
    shouldSendOffHoursNotice, muteChat, isChatMuted, getCanonicalChatId, registerLidPhoneLink
} from './src/services/whatsapp.js';

console.log('🧪 === PRUEBAS DEL CONTROL DE HORARIOS (CONTADURÍA PÚBLICA) ===\n');

const testCases = [
    {
        desc: 'Martes a las 9:30 AM (Horario Mañana laboral)',
        isoTime: '2026-09-15T09:30:00', // Martes
        expectedOpen: true
    },
    {
        desc: 'Martes a la 1:15 PM (Receso almuerzo 12:30 a 14:00)',
        isoTime: '2026-09-15T13:15:00', // Martes
        expectedOpen: false
    },
    {
        desc: 'Jueves a las 3:30 PM (Horario Tarde laboral)',
        isoTime: '2026-09-17T15:30:00', // Jueves
        expectedOpen: true
    },
    {
        desc: 'Viernes a las 6:15 PM (Después del cierre 18:00)',
        isoTime: '2026-09-18T18:15:00', // Viernes
        expectedOpen: false
    },
    {
        desc: 'Sábado a las 10:00 AM (Día no laboral)',
        isoTime: '2026-09-19T10:00:00', // Sábado
        expectedOpen: false
    },
    {
        desc: 'Domingo a las 3:00 PM (Día no laboral)',
        isoTime: '2026-09-20T15:00:00', // Domingo
        expectedOpen: false
    },
    { desc: 'Lunes 8:29 AM (antes de abrir)', isoTime: '2026-09-14T08:29:59', expectedOpen: false },
    { desc: 'Lunes 8:30 AM (apertura)', isoTime: '2026-09-14T08:30:00', expectedOpen: true },
    { desc: 'Lunes 2:00 PM (reapertura)', isoTime: '2026-09-14T14:00:00', expectedOpen: true },
    { desc: 'Viernes 25 dic (Navidad)', isoTime: '2026-12-25T10:00:00', expectedOpen: false },
    { desc: 'Viernes Santo 2026', isoTime: '2026-04-03T10:00:00', expectedOpen: false },
    { desc: 'Lunes 12 oct 2026 (Día de la Raza)', isoTime: '2026-10-12T10:00:00', expectedOpen: false },
    { desc: 'Lunes 15 jun 2026 (Sagrado Corazón)', isoTime: '2026-06-15T10:00:00', expectedOpen: false }
];

let allPassed = true;

for (const tc of testCases) {
    const result = scheduleGuard.isWithinOperatingHours(tc.isoTime);
    const passed = result.isOpen === tc.expectedOpen;

    if (passed) {
        console.log(`✅ PASÓ: [${tc.desc}] -> isOpen: ${result.isOpen}`);
    } else {
        allPassed = false;
        console.error(`❌ FALLÓ: [${tc.desc}] -> Se esperaba isOpen: ${tc.expectedOpen}, pero se obtuvo: ${result.isOpen}`);
        console.error(`   Detalles:`, result);
    }
}

console.log('\n----------------------------------------------------');
if (allPassed) {
    console.log('🎉 ¡Todas las pruebas de validación de horarios pasaron con éxito!\n');
} else {
    console.error('⚠️ Algunas pruebas fallaron.');
    process.exit(1);
}

// Probar mensaje de fuera de horario
console.log('📜 Mensaje configurado de fuera de horario:');
console.log('----------------------------------------------------');
console.log(scheduleGuard.getOffHoursMessage());
console.log('----------------------------------------------------\n');

// --- Regresiones: el bot avisaba "fuera de horario" con la contadora disponible ---
const CLOSED = '2026-09-15T20:00:00', OPEN = '2026-09-15T09:30:00';
assert.strictEqual(shouldSendOffHoursNotice('573000000010@s.whatsapp.net', OPEN), false, 'Nunca avisar con la oficina abierta');
assert.strictEqual(shouldSendOffHoursNotice('573000000010@s.whatsapp.net', CLOSED), true, 'Avisar con la oficina cerrada');
assert.strictEqual(shouldSendOffHoursNotice('573000000010@s.whatsapp.net', CLOSED), false, 'Respetar la espera entre avisos');
muteChat('573000000011@s.whatsapp.net');
assert.strictEqual(shouldSendOffHoursNotice('573000000011@s.whatsapp.net', CLOSED), false, 'No avisar si la contadora atiende el chat');

// El número propio en mensajes de la contadora no debe asociarse al cliente
const own = { fromMe: true, senderPn: '573000000001@s.whatsapp.net' };
assert.strictEqual(getCanonicalChatId('555666777888999@lid', own), '555666777888999@lid');
// Y el silencio se conserva al conocer después el teléfono de ese cliente
muteChat('555666777888999@lid');
registerLidPhoneLink('555666777888999@lid', '573000000012@s.whatsapp.net');
assert.strictEqual(isChatMuted('573000000012@s.whatsapp.net'), true);

// La IA recibe el estado real y el aviso muestra el horario vigente
assert.ok(scheduleGuard.getLiveStatusPrompt(OPEN).includes('ABIERTA'));
assert.ok(scheduleGuard.getLiveStatusPrompt(CLOSED).includes('CERRADA'));
assert.ok(scheduleGuard.getOffHoursMessage().includes('Lunes a Viernes de '));

// Variables BUSINESS_*
assert.deepStrictEqual(buildRangesFromEnv({ morning: ['8:00', '12:00'], afternoon: ['13:00', '17:00'] }),
    [{ start: '08:00', end: '12:00' }, { start: '13:00', end: '17:00' }]);
assert.strictEqual(buildRangesFromEnv({ morning: ['8:00', ''], afternoon: ['13:00', '17:00'] }), null);
assert.strictEqual(buildRangesFromEnv({ morning: [undefined, undefined], afternoon: [undefined, undefined] }), null);
console.log('✅ Regresiones de aviso fuera de horario verificadas.');
process.exit(0);

