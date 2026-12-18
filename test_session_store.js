import assert from 'assert';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { SessionStore } from './src/services/sessionStore.js';

console.log('=== PRUEBAS DE LA COPIA DE SESIÓN DE WHATSAPP ===');

// Simula la API REST de Supabase en memoria
const rows = new Map();
let failing = false;
const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    if (failing || req.headers.apikey !== 'sb_secret_prueba') return res.writeHead(503).end();
    const params = new URL(req.url, 'http://x').searchParams;
    if (req.method === 'POST') {
        for (const row of JSON.parse(body)) rows.set(row.name, row);
        return res.writeHead(201).end();
    }
    if (req.method === 'DELETE') {
        const filter = params.get('name');
        if (filter === 'not.is.null') rows.clear();
        else for (const name of JSON.parse(`[${filter.slice(4, -1)}]`)) rows.delete(name);
        return res.writeHead(204).end();
    }
    const offset = Number(params.get('offset'));
    const page = [...rows.values()].sort((a, b) => (a.name < b.name ? -1 : 1)).slice(offset, offset + Number(params.get('limit')));
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(page));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sesion-'));
const create = (folder, key = 'sb_secret_prueba') =>
    new SessionStore({ url: `http://127.0.0.1:${server.address().port}`, key, folder: path.join(root, folder) });

try {
    // 1. Guardar y recuperar en un disco vacío (más de una página de filas)
    const first = create('a');
    const auth = await first.useAuthState();
    auth.state.creds.me = { id: '573000000001:1@s.whatsapp.net' };
    await auth.saveCreds();
    const preKeys = Object.fromEntries(Array.from({ length: 1100 }, (_, i) => [i, { public: Buffer.from([i % 256]), private: Buffer.from('p') }]));
    await auth.state.keys.set({ 'pre-key': preKeys, session: { '573000000002:0': Buffer.from('signal'), 'x.1': Buffer.from('borrar') } });
    await auth.state.keys.set({ session: { 'x.1': null } });
    await first.flush();
    assert.strictEqual(rows.size, 1102);
    assert.ok(![...rows.values()].some(r => r.data.includes('573000000001')), 'Los datos deben ir cifrados');

    const second = await create('b').useAuthState();
    assert.strictEqual(second.state.creds.me.id, '573000000001:1@s.whatsapp.net');
    assert.deepStrictEqual(second.state.creds.noiseKey, auth.state.creds.noiseKey);
    const restored = await second.state.keys.get('session', ['573000000002:0', 'x.1']);
    assert.deepStrictEqual(Buffer.from(restored['573000000002:0']), Buffer.from('signal'));
    assert.ok(!restored['x.1']);
    assert.ok((await second.state.keys.get('pre-key', ['1099']))['1099']);
    console.log('   ✓ Sesión guardada cifrada y recuperada.');

    // 2. Borrado selectivo de claves ya guardadas
    await auth.state.keys.set({ 'pre-key': { 5: null } });
    await first.flush();
    assert.ok(!rows.has('pre-key-5.json'));
    assert.strictEqual(rows.size, 1101);

    // 3. Base caída: no arranca vacío ni pierde cambios
    failing = true;
    await assert.rejects(create('c').useAuthState());
    first.save('creds.json', '"nuevo"');
    await assert.rejects(first.flush());
    failing = false;
    await first.flush();
    assert.strictEqual(first.decrypt(rows.get('creds.json').data), '"nuevo"');
    console.log('   ✓ Caídas de la base toleradas sin perder la sesión.');

    // 4. Cierre de sesión
    await first.clear();
    assert.strictEqual(rows.size, 0);

    // 5. Sin configurar, todo sigue en disco
    const local = new SessionStore({ url: '', key: '', folder: path.join(root, 'd') });
    await (await local.useAuthState()).saveCreds();
    await local.flush();
    assert.ok(fs.existsSync(path.join(root, 'd', 'creds.json')));
    console.log('✔ TODAS LAS PRUEBAS DE LA COPIA DE SESIÓN PASARON');
} finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
}
