import { max6Snapshot } from './max6-direct-status.mjs';

const base = 'http://192.168.0.1';
const tokenHeader = '__RequestVerificationToken';
const utf8 = new TextEncoder();
const messages = {
    unavailable: 'Prohlížeč se nespojil se správou MAX6 na 192.168.0.1.',
    device: 'Na adrese 192.168.0.1 se nepodařilo ověřit model MAX6.',
    setup: 'Pro první nastavení nové MAX6 otevřete v mapě místní čtečku.',
    auth_failed: 'Ověřte uživatelské heslo této MAX6.',
    busy: 'Správa MAX6 je otevřená v jiné relaci.',
    locked: 'MAX6 dočasně blokuje další pokusy o přihlášení.',
    session: 'MAX6 nepotvrdila platnou přihlašovací relaci.',
    unsupported: 'Firmware MAX6 tuto funkci nepodporuje.',
    protocol: 'Nepodařilo se ověřit odpověď správy MAX6.',
};
const firmwareCodes = {
    '100002': 'unsupported', '100003': 'session', '125002': 'session', '125003': 'session',
    '108002': 'auth_failed', '108006': 'auth_failed', '108003': 'busy', '108007': 'locked',
    '115002': 'setup',
};
const fail = code => Object.assign(new Error(messages[code]), { code });
const validToken = value => typeof value === 'string' && /^[!-~]{1,1024}$/.test(value);

async function request(path, { signal, credentials = 'include', body, tokens, timeout = 6000 } = {}) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) throw signal.reason;
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, timeout);
    try {
        const headers = {};
        if (body) {
            if (!tokens?.length) throw fail('protocol');
            headers['Content-Type'] = 'application/xml';
            headers[tokenHeader] = tokens.length > 1 ? tokens.shift() : tokens[0];
        }
        const response = await fetch(base + path, {
            method: body ? 'POST' : 'GET', headers, body, credentials, mode: 'cors',
            cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error',
            targetAddressSpace: 'local', signal: controller.signal,
        });
        if (response.status === 401 && credentials === 'include' && !body) throw fail('session');
        if (response.status !== 200 || !response.body) throw fail('unavailable');
        if (tokens) {
            const fresh = ['one', 'two', ''].map(suffix => response.headers.get(tokenHeader + suffix))
                .filter(validToken);
            if (fresh.length) tokens.splice(0, tokens.length, ...fresh);
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let text = '', bytes = 0;
        for (;;) {
            const {done, value} = await reader.read();
            if (done) return text + decoder.decode();
            bytes += value.byteLength;
            if (bytes > 262144) {
                abort();
                throw fail('protocol');
            }
            text += decoder.decode(value, {stream: true});
        }
    } catch (err) {
        if (signal?.aborted) throw signal.reason;
        if (Object.hasOwn(messages, err?.code)) throw err;
        throw fail('unavailable');
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
    }
}

function field(xml, tag) {
    return xml.querySelector(':scope > ' + tag)?.textContent.trim() || '';
}
function parseXml(raw) {
    if (/<!DOCTYPE|<!ENTITY/i.test(raw)) throw fail('protocol');
    const root = new DOMParser().parseFromString(raw, 'application/xml').documentElement;
    if (root.nodeName === 'error') throw fail(firmwareCodes[field(root, 'code')] || 'protocol');
    if (root.nodeName !== 'response' || root.querySelector('parsererror')) throw fail('protocol');
    return root;
}

export async function probeMax6({ signal } = {}) {
    const raw = await request('/api/device/basic_information', { credentials: 'omit', signal });
    let info;
    try { info = parseXml(raw); } catch { throw fail('device'); }
    if (field(info, 'devicename').toUpperCase() !== 'H362-383') throw fail('device');
    if (!globalThis.crypto?.subtle) throw fail('unsupported');
    return { factoryDefault: field(info, 'restore_default_status') === '1' };
}

function toHex(bytes) {
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}
function fromHex(hex) {
    return Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16));
}

async function makeProof(password, nonce, challenge) {
    const server = field(challenge, 'servernonce');
    const salt = field(challenge, 'salt');
    const count = field(challenge, 'iterations');
    if (!server.startsWith(nonce) || !/^[A-Za-z0-9+/=_-]{65,512}$/.test(server) ||
        !/^(?:[A-Fa-f0-9]{2}){8,128}$/.test(salt) || !/^\d{1,7}$/.test(count) ||
        Number(count) < 1 || Number(count) > 1000000) throw fail('protocol');
    const key = await crypto.subtle.importKey('raw', utf8.encode(password), 'PBKDF2', false, ['deriveBits']);
    const salted = new Uint8Array(await crypto.subtle.deriveBits({
        name: 'PBKDF2', hash: 'SHA-256', iterations: Number(count), salt: fromHex(salt),
    }, key, 256));
    async function hmacKey(bytes, usages) {
        return crypto.subtle.importKey('raw', bytes, {name: 'HMAC', hash: 'SHA-256'}, false, usages);
    }
    // MAX6 uses the labels and the nonce transcript as HMAC keys, as in its native client.
    const transcript = await hmacKey(utf8.encode([nonce, server, server].join(',')), ['sign', 'verify']);
    const labelled = async label => crypto.subtle.sign('HMAC', await hmacKey(utf8.encode(label), ['sign']), salted);
    try {
        const client = new Uint8Array(await labelled('Client Key'));
        const digest = await crypto.subtle.digest('SHA-256', client);
        const signature = new Uint8Array(await crypto.subtle.sign('HMAC', transcript, digest));
        const proof = toHex(client.map((byte, i) => byte ^ signature[i]));
        const serverKey = await labelled('Server Key');
        return {
            request: '<request><clientproof>' + proof + '</clientproof><finalnonce>' + server + '</finalnonce></request>',
            verify: signature => /^[a-fA-F0-9]{64}$/.test(signature) &&
                crypto.subtle.verify('HMAC', transcript, fromHex(signature), serverKey),
        };
    } finally {
        salted.fill(0);
    }
}

async function readStatus(options) {
    const radio = parseXml(await request('/api/device/signal', options));
    let info = null;
    try { info = parseXml(await request('/api/device/information', options)); }
    catch (error) { if (error.code !== 'unsupported') throw error; }
    return max6Snapshot(radio, info);
}

async function readBandModes(options) {
    const config = parseXml(await request('/api/net/lock-freq', options));
    const modes = {};
    for (const radio of ['lte', 'nr']) {
        const sections = config.querySelectorAll(':scope > ' + radio + '_info');
        if (sections.length !== 1) throw fail('protocol');
        for (const name of ['lock_mode', 'all_bands', 'freq_infos']) {
            if (sections[0].querySelectorAll(':scope > ' + name).length !== 1) throw fail('protocol');
        }
        const mode = field(sections[0], 'lock_mode');
        if (!/^(?:0|[1-9]\d?)$/.test(mode)) throw fail('protocol');
        modes[radio] = mode === '0' ? 'auto' : 'locked';
    }
    return modes;
}

function sessionHandle(tokens) {
    let closed = false;
    async function read(operation, signal) {
        if (closed) throw fail('session');
        return operation({tokens, signal});
    }
    return {
        status: ({signal} = {}) => read(readStatus, signal),
        bandModes: ({signal} = {}) => read(readBandModes, signal),
        async logout() {
            if (closed) return;
            closed = true;
            // Consume this handle's current token once, even if the device went offline.
            try {
                parseXml(await request('/api/user/logout', {
                    tokens, body: '<request><Logout>1</Logout></request>', timeout: 2500,
                }));
            } finally { tokens.length = 0; }
        },
    };
}

export async function loginMax6(password, { signal } = {}) {
    if (typeof password !== 'string' || !password.length || password.length > 512) throw fail('auth_failed');
    if ((await probeMax6({signal})).factoryDefault) throw fail('setup');
    const tokens = [];
    const page = document.createElement('template');
    page.innerHTML = await request('/', {signal, tokens});
    const meta = Array.from(page.content.querySelectorAll('meta[name="csrf_token"]'), e => e.content).filter(validToken);
    if (meta.length) tokens.splice(0, tokens.length, ...meta);
    if (!tokens.length) {
        const token = field(parseXml(await request('/api/webserver/token', {signal, tokens})), 'token');
        if (validToken(token)) tokens.push(token);
    }
    const nonce = toHex(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = parseXml(await request('/api/user/challenge_login', {signal, tokens,
        body: '<request><username>admin</username><firstnonce>' + nonce + '</firstnonce><mode>1</mode></request>',
    }));
    const proof = await makeProof(password, nonce, challenge);
    const reply = parseXml(await request('/api/user/authentication_login', {signal, tokens, body: proof.request}));
    if (!await proof.verify(field(reply, 'serversignature'))) throw fail('protocol');
    const session = sessionHandle(tokens);
    try {
        const snapshot = await session.status({signal});
        return { ...session, snapshot };
    } catch (err) {
        // A valid server signature preceded the failed readback. Release the normal login.
        try { await session.logout(); } catch { /* Keep the original readback error. */ }
        throw err;
    }
}
