import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { BufferJSON, useMultiFileAuthState } from '@whiskeysockets/baileys';

const FLUSH_DELAY_MS = 1000;
const RETRY_DELAY_MS = 5000;
const REQUEST_TIMEOUT_MS = 15000;
const PAGE_SIZE = 1000;
const UPSERT_CHUNK = 200;
const DELETE_CHUNK = 50;

const toFileName = (name) => name.replace(/\//g, '__').replace(/:/g, '-');

function chunk(items, size) {
    const chunks = [];
    for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
    return chunks;
}

/**
 * Copia cifrada de la sesión de WhatsApp en Supabase. El plan gratuito de Render borra el disco en cada
 * reinicio; con esta copia el bot recupera la sesión sin volver a escanear el QR.
 * Sin url o key queda desactivada y la sesión vive solo en disco.
 */
export class SessionStore {
    constructor({ url, key, folder, table = 'whatsapp_session' }) {
        this.enabled = Boolean(url && key);
        this.folder = folder;
        this.pending = new Map(); // archivo -> contenido (null = borrar)
        this.timer = null;
        this.chain = Promise.resolve();
        this.restored = false;
        if (this.enabled) {
            this.endpoint = `${url.replace(/\/+$/, '')}/rest/v1/${table}`;
            this.apiKey = key;
            this.cipherKey = Buffer.from(crypto.hkdfSync('sha256', key, '', 'whatsapp-session', 32));
        }
    }

    encrypt(text) {
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv('aes-256-gcm', this.cipherKey, iv);
        const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    }

    decrypt(payload) {
        const raw = Buffer.from(payload, 'base64');
        const decipher = crypto.createDecipheriv('aes-256-gcm', this.cipherKey, raw.subarray(0, 12));
        decipher.setAuthTag(raw.subarray(12, 28));
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    }

    async request(query, options = {}) {
        const headers = { apikey: this.apiKey, 'Content-Type': 'application/json', ...options.headers };
        // Solo las claves antiguas (JWT) se envían también como Bearer
        if (this.apiKey.startsWith('eyJ')) headers.Authorization = `Bearer ${this.apiKey}`;
        const res = await fetch(`${this.endpoint}${query}`, {
            ...options,
            headers,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        if (!res.ok) throw new Error(`Supabase respondió ${res.status}`);
        return res;
    }

    /**
     * Recupera la sesión una vez por arranque. Si la base no responde lanza error: arrancar sin sesión
     * mostraría un QR nuevo y acabaría reemplazando una sesión válida.
     */
    async restore() {
        if (!this.enabled || this.restored) return;
        if (fs.existsSync(path.join(this.folder, 'creds.json'))) {
            this.restored = true;
            return;
        }

        const rows = [];
        for (let offset = 0; ; offset += PAGE_SIZE) {
            const res = await this.request(`?select=name,data&order=name&limit=${PAGE_SIZE}&offset=${offset}`);
            const page = await res.json();
            rows.push(...page);
            if (page.length < PAGE_SIZE) break;
        }

        let files;
        try {
            files = rows.map(row => [path.basename(row.name), this.decrypt(row.data)]);
        } catch {
            console.warn('⚠️ [Sesión] La copia no se puede descifrar (¿cambió la clave de Supabase?). Se pedirá un QR nuevo.');
            await this.clear();
            this.restored = true;
            return;
        }

        await fs.promises.mkdir(this.folder, { recursive: true });
        // creds.json al final: su presencia indica que la restauración está completa
        files.sort(([a], [b]) => (a === 'creds.json') - (b === 'creds.json'));
        for (const [name, content] of files) {
            await fs.promises.writeFile(path.join(this.folder, name), content, 'utf8');
        }
        this.restored = true;
        console.log(files.length
            ? `💾 [Sesión] Sesión de WhatsApp recuperada (${files.length} archivos).`
            : '💾 [Sesión] Aún no hay sesión guardada. Se guardará al vincular.');
    }

    save(name, content) {
        if (!this.enabled) return;
        this.pending.set(toFileName(name), content);
        this.schedule(FLUSH_DELAY_MS);
    }

    schedule(delayMs) {
        if (this.timer) return;
        this.timer = setTimeout(() => {
            this.flush().catch(() => {});
        }, delayMs);
        this.timer.unref?.();
    }

    /** Envía los cambios pendientes, siempre en orden. */
    flush() {
        clearTimeout(this.timer);
        this.timer = null;
        const run = this.chain.then(() => this.flushNow());
        this.chain = run.catch(() => {});
        return run;
    }

    async flushNow() {
        if (!this.enabled || this.pending.size === 0) return;
        const batch = this.pending;
        this.pending = new Map();
        try {
            const entries = [...batch];
            const upserts = entries
                .filter(([, content]) => content !== null)
                .map(([name, content]) => ({ name, data: this.encrypt(content), updated_at: new Date().toISOString() }));
            const deletes = entries.filter(([, content]) => content === null).map(([name]) => name);

            for (const rows of chunk(upserts, UPSERT_CHUNK)) {
                await this.request('?on_conflict=name', {
                    method: 'POST',
                    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
                    body: JSON.stringify(rows)
                });
            }
            for (const names of chunk(deletes, DELETE_CHUNK)) {
                const list = names.map(n => `"${n.replace(/(["\\])/g, '\\$1')}"`).join(',');
                await this.request(`?name=in.${encodeURIComponent(`(${list})`)}`, { method: 'DELETE' });
            }
        } catch (err) {
            // Reponer lo no enviado sin pisar cambios más recientes
            for (const [name, content] of batch) {
                if (!this.pending.has(name)) this.pending.set(name, content);
            }
            console.warn(`⚠️ [Sesión] No se pudo guardar la copia, se reintentará: ${err.message}`);
            this.schedule(RETRY_DELAY_MS);
            throw err;
        }
    }

    /** Borra la copia (cierre de sesión o reinicio manual). */
    clear() {
        if (!this.enabled) return Promise.resolve();
        clearTimeout(this.timer);
        this.timer = null;
        this.pending.clear();
        const run = this.chain.then(() => this.request('?name=not.is.null', { method: 'DELETE' }));
        this.chain = run.catch(() => {});
        return run;
    }

    /** Igual que useMultiFileAuthState, pero replicando cada cambio en la copia. */
    async useAuthState() {
        await this.restore();
        const { state, saveCreds } = await useMultiFileAuthState(this.folder);
        if (!this.enabled) return { state, saveCreds };

        const serialize = (value) => JSON.stringify(value, BufferJSON.replacer);
        return {
            state: {
                creds: state.creds,
                keys: {
                    get: state.keys.get,
                    set: async (data) => {
                        await state.keys.set(data);
                        for (const category in data) {
                            for (const id in data[category]) {
                                const value = data[category][id];
                                this.save(`${category}-${id}.json`, value ? serialize(value) : null);
                            }
                        }
                    }
                }
            },
            saveCreds: async () => {
                await saveCreds();
                this.save('creds.json', serialize(state.creds));
            }
        };
    }
}
