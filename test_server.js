import assert from 'assert';
import http from 'http';

// Fijar puerto de prueba para no colisionar
process.env.PORT = '4005';
const { startWebServer } = await import('./src/server.js');
const { setSessionLinkedForTest } = await import('./src/services/whatsapp.js');

console.log("=== INICIANDO PRUEBAS DEL SERVIDOR HTTP Y RENDER ===");

const server = startWebServer(4005);

function makeRequest(path, method = 'GET', headers = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port: 4005,
            path: path,
            method: method,
            headers: {
                'Host': 'localhost:4005',
                ...headers
            }
        }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => resolve({
                statusCode: res.statusCode,
                headers: res.headers,
                body: data
            }));
        });

        req.on('error', reject);
        req.end();
    });
}

async function runServerTests() {
    try {
        // 1. Probar Healthcheck GET /health
        console.log("1. Probando GET /health (Sonda de Render)...");
        const healthRes = await makeRequest('/health');
        assert.strictEqual(healthRes.statusCode, 200, "Debe responder 200 OK");
        const healthBody = JSON.parse(healthRes.body);
        assert.strictEqual(healthBody.status, 'ok');
        assert.strictEqual(healthBody.service, 'chatbot-contaduria');
        assert.ok(typeof healthBody.uptimeSeconds === 'number');
        assert.ok(typeof healthBody.memoryUsageMB === 'number');
        console.log(`   ✓ Healthcheck respondió 200 (RAM en uso: ${healthBody.memoryUsageMB} MB).`);

        // 2. Probar Healthcheck HEAD /health
        console.log("2. Probando HEAD /health...");
        const headRes = await makeRequest('/health', 'HEAD');
        assert.strictEqual(headRes.statusCode, 200);
        assert.strictEqual(headRes.body, '', "El método HEAD no debe retornar cuerpo");
        console.log("   ✓ HEAD /health respondió correctamente.");

        // 3. Probar Encabezados de Seguridad (CSP, nosniff, DENY, etc.)
        console.log("3. Verificando Encabezados de Seguridad HTTP...");
        assert.strictEqual(healthRes.headers['x-content-type-options'], 'nosniff');
        assert.strictEqual(healthRes.headers['x-frame-options'], 'DENY');
        assert.ok(healthRes.headers['content-security-policy'], "Debe incluir política CSP");
        console.log("   ✓ Encabezados de seguridad verificados.");

        // 4. Probar Restricción de Métodos (Rechazo de POST/PUT/DELETE)
        console.log("4. Probando rechazo de métodos no permitidos (POST /health)...");
        const postRes = await makeRequest('/health', 'POST');
        assert.strictEqual(postRes.statusCode, 405, "Debe responder 405 Method Not Allowed");
        console.log("   ✓ Método no permitido bloqueado exitosamente.");

        // 5. Probar Endpoint de Estado /status
        console.log("5. Probando GET /status...");
        const statusRes = await makeRequest('/status');
        assert.strictEqual(statusRes.statusCode, 200);
        const statusBody = JSON.parse(statusRes.body);
        assert.strictEqual(statusBody.status, 'running');
        assert.ok('whatsappStatus' in statusBody);
        console.log("   ✓ GET /status respondió correctamente.");

        // 6. Probar Panel Web /qr
        console.log("6. Probando GET /qr...");
        const qrRes = await makeRequest('/qr');
        assert.strictEqual(qrRes.statusCode, 200);
        assert.ok(qrRes.body.includes('<!DOCTYPE html>'));
        assert.ok(qrRes.body.includes('Despacho de Contaduría Pública'));
        console.log("   ✓ Panel web /qr renderizado correctamente.");

        // 7. /reset no acepta GET, otros orígenes, ni desvincular un WhatsApp activo
        console.log("7. Probando protección de /reset...");
        assert.strictEqual((await makeRequest('/reset')).statusCode, 405);
        assert.strictEqual((await makeRequest('/reset', 'POST')).statusCode, 403);
        assert.strictEqual((await makeRequest('/reset', 'POST', { Origin: 'https://otro.example' })).statusCode, 403);
        setSessionLinkedForTest(true);
        assert.strictEqual((await makeRequest('/reset', 'POST', { Origin: 'http://localhost:4005' })).statusCode, 409);
        assert.ok(!(await makeRequest('/qr')).body.includes('action="/reset"'), 'Sin botón de reinicio si está vinculado');
        setSessionLinkedForTest(false);
        console.log("   ✓ Reinicio protegido.");

        console.log("\n=======================================================");
        console.log("✔ TODAS LAS PRUEBAS DEL SERVIDOR WEB PASARON CON ÉXITO");
        console.log("=======================================================\n");

    } catch (err) {
        console.error("Error en pruebas del servidor:", err);
        process.exit(1);
    } finally {
        server.close(() => {
            console.log("Servidor de pruebas cerrado.");
            process.exit(0);
        });
    }
}

runServerTests();
