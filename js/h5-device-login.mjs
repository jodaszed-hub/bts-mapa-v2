// The platform passkey's PRF supplies the key only after user verification.
// Only the AES-GCM envelope is stored on the map's origin.
const PREFIX = 'bts-mapa-v2:h5:device-login:v1:';
const utf8 = new TextEncoder();

function failure(code) {
    return Object.assign(new Error(code), { code });
}

function loginValid(username, password) {
    return typeof username === 'string' && username.length > 0 && username.length <= 128 && username.trim() === username
        && typeof password === 'string' && password.length > 0 && password.length <= 512;
}

function bytes(value) {
    return ArrayBuffer.isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value);
}

function encode(value) {
    return btoa(String.fromCharCode(...bytes(value)));
}

function decode(value) {
    if (typeof value !== 'string' || value.length > 8192) throw failure('invalid');
    return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}

function parseRecord(raw) {
    try {
        if (raw.length > 12000) throw failure('invalid');
        const data = JSON.parse(raw);
        const id = decode(data.id), salt = decode(data.salt), iv = decode(data.iv), ciphertext = decode(data.ciphertext);
        if (!id.length || id.length > 1023 || salt.length !== 32 || iv.length !== 12 || ciphertext.length <= 16) throw failure('invalid');
        return { id, salt, iv, ciphertext };
    } catch {
        throw failure('invalid');
    }
}

export function createH5DeviceLogin(browser = globalThis) {
    const crypto = browser.crypto;
    const manager = browser.navigator?.credentials;
    const supported = Boolean(browser.isSecureContext && browser.PublicKeyCredential && crypto?.subtle
        && typeof crypto.getRandomValues === 'function' && typeof manager?.create === 'function' && typeof manager.get === 'function');
    const random = size => crypto.getRandomValues(new Uint8Array(size));
    const nameFor = address => PREFIX + address;
    const aad = address => utf8.encode(nameFor(address));

    function read(address) {
        try { return browser.localStorage.getItem(nameFor(address)); }
        catch { throw failure('storage'); }
    }

    function check(signal) {
        if (signal?.aborted) throw failure('cancelled');
        if (!supported) throw failure('unsupported');
    }

    async function ceremony(method, publicKey, signal) {
        check(signal);
        let credential;
        try { credential = await manager[method]({ publicKey, ...(signal && { signal }) }); }
        catch (error) {
            if (signal?.aborted || ['NotAllowedError', 'AbortError', 'TimeoutError'].includes(error?.name)) throw failure('cancelled');
            if (['NotSupportedError', 'SecurityError', 'ConstraintError'].includes(error?.name)) throw failure('unsupported');
            throw failure('unlock');
        }
        check(signal);
        if (!credential) throw failure('cancelled');
        if (credential.type !== 'public-key' || credential.authenticatorAttachment === 'cross-platform') throw failure('unsupported');
        return credential;
    }

    async function encryptionKey(savedId, salt, signal) {
        let id = savedId;
        let output;
        const extensions = { prf: { eval: { first: salt } } };
        if (!id) {
            const credential = await ceremony('create', { challenge: random(32), rp: { name: 'BTS mapa' },
                user: { id: random(32), name: 'Anténa H5', displayName: 'Přihlášení k H5' },
                pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
                authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
                attestation: 'none', extensions }, signal);
            const prf = credential.getClientExtensionResults?.()?.prf;
            if (!prf?.enabled) throw failure('unsupported');
            id = bytes(credential.rawId);
            if (!id.length || id.length > 1023) throw failure('unlock');
            output = prf.results?.first;
        }
        // Some authenticators enable PRF on creation but evaluate it only on assertion.
        if (!output) {
            const credential = await ceremony('get', { challenge: random(32), userVerification: 'required',
                allowCredentials: [{ type: 'public-key', id, transports: ['internal'] }], extensions }, signal);
            if (encode(credential.rawId) !== encode(id)) throw failure('unlock');
            output = credential.getClientExtensionResults?.()?.prf?.results?.first;
        }
        if (output?.byteLength !== 32) throw failure('unsupported');
        const secret = bytes(output);
        try {
            const key = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt', 'decrypt']);
            return { key, id };
        } catch { throw failure('unlock'); }
        finally { secret.fill(0); }
    }

    async function save(address, username, password, signal) {
        check(signal);
        if (!loginValid(username, password)) throw failure('invalid');
        const previous = read(address);
        const existing = previous === null ? null : parseRecord(previous);
        const salt = random(32), iv = random(12);
        const { key, id } = await encryptionKey(existing?.id, salt, signal);
        const plaintext = utf8.encode(JSON.stringify({ username, password }));
        let ciphertext;
        try { ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(address) }, key, plaintext); }
        catch { throw failure('unlock'); }
        finally { plaintext.fill(0); }
        check(signal);
        const raw = JSON.stringify({ id: encode(id), salt: encode(salt), iv: encode(iv), ciphertext: encode(ciphertext) });
        if (read(address) !== previous) throw failure('storage');
        try { browser.localStorage.setItem(nameFor(address), raw); }
        catch { throw failure('storage'); }
        if (read(address) !== raw) throw failure('storage');
        return true;
    }

    async function get(address, signal) {
        check(signal);
        const raw = read(address);
        if (raw === null) return null;
        const record = parseRecord(raw);
        const { key } = await encryptionKey(record.id, record.salt, signal);
        let plaintext;
        try {
            plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.iv, additionalData: aad(address) }, key, record.ciphertext);
        } catch { throw failure('unlock'); }
        try {
            check(signal);
            if (read(address) !== raw) throw failure('storage');
            let login;
            try { login = JSON.parse(new TextDecoder().decode(plaintext)); }
            catch { throw failure('invalid'); }
            if (!loginValid(login?.username, login?.password)) throw failure('invalid');
            return { username: login.username, password: login.password };
        } finally { bytes(plaintext).fill(0); }
    }

    return { supported, save, get,
        has(address) {
            try { return read(address) !== null; }
            catch { return false; }
        },
        forget(address) {
            try { browser.localStorage.removeItem(nameFor(address)); return read(address) === null; }
            catch { return false; }
        } };
}
