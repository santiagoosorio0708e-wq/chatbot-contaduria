import assert from 'assert';
import fs from 'fs';
import { jidDecode, jidEncode } from '@whiskeysockets/baileys';
import {
    TtlCacheStore,
    cacheSentMessage,
    getCachedSentMessage,
    updateSavedContactEntry,
    isSavedContact,
    registerLidPhoneLink,
    getCanonicalChatId,
    clearSavedContactsForTest
} from './src/services/whatsapp.js';
import { geminiService, buildGeminiContents } from './src/services/gemini.js';

console.log('=== INICIANDO PRUEBAS DE CONTACTOS GUARDADOS, ENTREGA SIGNAL Y MULTI-USUARIO ===');

async function runTests() {
    clearSavedContactsForTest();

    // 1. Prueba de detección de contactos agregados vs desconocidos
    console.log('1. Probando filtro de contactos agregados por la contadora vs desconocidos...');
    const savedPhoneJid = '573101112233@s.whatsapp.net';
    const savedLidJid = '199888777666555@lid';
    const unknownPhoneJid = '573209998877@s.whatsapp.net';
    const unknownLidJid = '244555666777888@lid';

    assert.strictEqual(isSavedContact(savedPhoneJid), false, 'Antes de sincronizar debe ser desconocido');

    updateSavedContactEntry({
        id: savedPhoneJid,
        jid: savedPhoneJid,
        lid: savedLidJid,
        name: 'Cliente Antiguo Juan Pérez',
        isSavedContact: true
    });

    assert.strictEqual(isSavedContact(savedPhoneJid), true, 'Debe reconocer el JID telefónico del contacto agregado');
    assert.strictEqual(isSavedContact(savedLidJid), true, 'Debe reconocer el @lid vinculado del contacto agregado');
    assert.strictEqual(isSavedContact('999111222333@lid', { senderPn: '573101112233@s.whatsapp.net' }), true, 'Debe reconocer por senderPn en msg.key');

    assert.strictEqual(isSavedContact(unknownPhoneJid), false, 'Número no agregado debe tratarse como desconocido');
    assert.strictEqual(isSavedContact(unknownLidJid), false, 'LID no agregado debe tratarse como desconocido');
    console.log('   ✓ Contactos agregados y desconocidos diferenciados con exactitud.');

    // 2. Prueba de eliminación de contacto de la agenda
    console.log('2. Probando eliminación de contacto en tiempo real...');
    updateSavedContactEntry({
        id: savedPhoneJid,
        jid: savedPhoneJid,
        lid: savedLidJid,
        isRemovedContact: true
    });
    assert.strictEqual(isSavedContact(savedPhoneJid), false, 'Tras eliminar el contacto de la agenda debe pasar a desconocido');
    assert.strictEqual(isSavedContact(savedLidJid), false, 'Su LID también debe pasar a desconocido');
    console.log('   ✓ Eliminación dinámica de contacto verificada.');

    // 3. Prueba de unificación canónica (@lid <-> @s.whatsapp.net)
    console.log('3. Probando unificación de sesión canónica (@lid <-> teléfono)...');
    registerLidPhoneLink('233908297838713@lid', '573154443322@s.whatsapp.net');
    assert.strictEqual(
        getCanonicalChatId('233908297838713@lid'),
        '573154443322@s.whatsapp.net',
        'Debe unificar el @lid al JID telefónico para no duplicar ni mezclar sesiones'
    );
    console.log('   ✓ Unificación de identidad verificada.');

    // 4. Prueba de caché de reintento Signal (`getMessage` y `TtlCacheStore`)
    console.log('4. Probando almacén de mensajes enviados para reintentos Signal (anti-mensajes demorados)...');
    const retryStore = new TtlCacheStore(5000, 3);
    retryStore.set('msg1:dev1', 1);
    retryStore.set('msg2:dev1', 2);
    retryStore.set('msg3:dev1', 1);
    retryStore.set('msg4:dev1', 1); // Supera maxEntries=3, expulsa el más antiguo
    assert.strictEqual(retryStore.get('msg1:dev1'), undefined, 'Debe respetar límite de memoria maxEntries');
    assert.strictEqual(retryStore.get('msg4:dev1'), 1, 'Debe conservar entradas recientes');

    const protoPayload = { extendedTextMessage: { text: 'Respuesta de prueba Estrella' } };
    cacheSentMessage('3EB0TESTMSGID001', protoPayload);
    assert.deepStrictEqual(getCachedSentMessage('3EB0TESTMSGID001'), protoPayload, 'getMessage debe recuperar el proto exacto en reintentos Signal');
    console.log('   ✓ Caché getMessage y TtlCacheStore verificados.');

    // 5. Prueba del parche anti '@lid@lid' en messages-send.js de Baileys
    console.log('5. Verificando integridad del parche en Baileys (messages-send.js)...');
    const sendJs = fs.readFileSync('node_modules/@whiskeysockets/baileys/lib/Socket/messages-send.js', 'utf8');
    assert.ok(sendJs.includes('const meLidUser = jidDecode('), 'messages-send.js debe tener aplicado el parche de jidDecode para me.lid');

    // Simulación directa de la lógica parcheada para me.lid sin ':device'
    const meLidRaw = '111222333444@lid';
    const meLidUser = jidDecode(meLidRaw)?.user;
    const encoded = jidEncode(meLidUser, 'lid', 0);
    assert.strictEqual(encoded, '111222333444@lid', 'Nunca debe producir @lid@lid doble');
    console.log('   ✓ Parche anti-@lid@lid verificado en Baileys.');

    // 6. Prueba de construcción estricta de historial `buildGeminiContents`
    console.log('6. Probando construcción y saneamiento de historial para Gemini...');
    const messyHistory = [
        { role: 'assistant', content: 'Mensaje huérfano inicial' },
        { role: 'user', content: 'Hola' },
        { role: 'user', content: 'Necesito declaración de renta' },
        { role: 'assistant', content: 'Con gusto, indícame tus datos.' },
        { role: 'user', content: 'Soy Ana Gómez de Cali' }
    ];
    const contents = buildGeminiContents(messyHistory);
    assert.strictEqual(contents[0].role, 'user', 'El historial enviado a Gemini SIEMPRE debe empezar en user');
    assert.strictEqual(contents[0].parts[0].text, 'Hola\nNecesito declaración de renta', 'Mensajes seguidos del usuario deben consolidarse');
    assert.strictEqual(contents[1].role, 'model', 'El segundo turno debe ser model');
    assert.strictEqual(contents[2].role, 'user', 'El tercer turno debe ser user');
    console.log('   ✓ Alternancia estricta de roles user/model verificada.');

    // 7. Prueba de concurrencia multi-usuario real sin mezcla de contextos
    console.log('7. Probando aislamiento concurrente entre múltiples desconocidos simultáneos...');
    const userRenta = '573010000001@s.whatsapp.net';
    const userExogena = '573010000002@s.whatsapp.net';
    geminiService.resetSession(userRenta);
    geminiService.resetSession(userExogena);

    const [resRenta, resExogena] = await Promise.all([
        geminiService.generateResponse(userRenta, 'Hola soy Pedro Martínez, tel 3010000001, CC 79111222, necesito presentar mi Declaración de Renta de persona natural.'),
        geminiService.generateResponse(userExogena, 'Buenas tardes soy Laura Ríos de Inversiones Sur SAS, NIT 901222333, tel 3010000002, requerimos Información Exógena ante la DIAN.')
    ]);

    assert.ok(resRenta.text && resRenta.text.length > 10, 'Usuario 1 debe recibir respuesta válida');
    assert.ok(resExogena.text && resExogena.text.length > 10, 'Usuario 2 debe recibir respuesta válida');

    const hist1 = geminiService.userSessions.get(userRenta)?.history || [];
    const hist2 = geminiService.userSessions.get(userExogena)?.history || [];
    assert.ok(hist1.some(m => m.content.includes('Pedro')), 'Sesión 1 debe conservar únicamente a Pedro');
    assert.ok(!hist1.some(m => m.content.includes('Laura')), 'Sesión 1 JAMÁS debe mezclarse con Laura');
    assert.ok(hist2.some(m => m.content.includes('Laura')), 'Sesión 2 debe conservar únicamente a Laura');
    assert.ok(!hist2.some(m => m.content.includes('Pedro')), 'Sesión 2 JAMÁS debe mezclarse con Pedro');
    console.log('   ✓ Aislamiento total de conversaciones simultáneas verificado.');

    clearSavedContactsForTest();
    console.log('\n=======================================================');
    console.log('✔ TODAS LAS PRUEBAS DE CONTACTOS, ENTREGA Y CONCURRENCIA PASARON');
    console.log('=======================================================\n');
}

runTests().catch(err => {
    console.error('❌ Falló prueba de estabilidad y contactos:', err);
    process.exit(1);
});
