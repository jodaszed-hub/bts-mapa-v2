// The Czech H5 exposes its customer dashboard over local HTTP. All requests stay
// on the one private address selected by the user. Browser LAN policy still applies.
import { createBandLockClient } from './h5-lock.mjs?v=12';

function failure(code) {
    return Object.assign(new Error(code), { code });
}

export function isPrivateH5Address(address) {
    if (typeof address !== 'string' || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(address)) return false;
    const parts = address.split('.');
    if (parts.some(part => String(Number(part)) !== part || Number(part) > 255)) return false;
    const [a, b] = parts.map(Number);
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const operatorByPlmn = { '23001': 'tmobile', '23002': 'o2' };
function plmn(raw) {
    return /^\d{5,6}$/.test(String(raw)) ? String(raw) : null;
}

function cellId(raw, bits) {
    let value;
    if (typeof raw === 'number' && Number.isSafeInteger(raw)) {
        value = raw;
    } else if (typeof raw === 'string' && /^(?:0x)?[\da-f]{1,12}$/i.test(raw.trim())) {
        value = parseInt(raw.trim(), 16);
    }
    return value >= 0 && value < 2 ** bits ? String(value) : null;
}

function number(raw, min, max) {
    if (typeof raw !== 'number' && (typeof raw !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(raw))) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value >= min && value <= max ? value : null;
}

function band(raw) {
    return /^[bn]?\d{1,3}$/i.test(String(raw)) ? String(raw) : null;
}

function tac(raw) {
    const text = String(raw).trim();
    return /^(?:0x)?[0-9a-f]{1,8}$/i.test(text) ? text : null;
}

function radioText(raw) {
    if (typeof raw !== 'string' && typeof raw !== 'number') return null;
    const text = String(raw).trim();
    if (!text || text.length > 64 || /[\x00-\x1f\x7f-\x9f]/.test(text) || /^(?:--?|n\/a|null|unknown)$/i.test(text)) return null;
    return text;
}

function channel(raw, max) {
    const value = number(raw, 0, max);
    return Number.isInteger(value) ? value : null;
}

export function h5CarrierRadio(type, band) {
    const typeTokens = (radioText(type) ?? '').toUpperCase().split(/[^A-Z0-9]+/);
    const bandTokens = (radioText(band) ?? '').toUpperCase().split(/[^A-Z0-9]+/);
    const lte = typeTokens.includes('LTE') || bandTokens.some(token => /^(?:LTE|B[1-9]\d{0,2})$/.test(token));
    const nr = typeTokens.includes('NR') || bandTokens.some(token => /^(?:NR|N[1-9]\d{0,2})$/.test(token));
    if (lte === nr) return null;
    return lte ? 'lte' : 'nr';
}

export function h5Carriers(ca, mode = '') {
    const carriers = [];
    const singleRadio = /^(?:LTE|4G|LTE ONLY)$/i.test(mode) ? 'lte' : /^(?:SA|5G SA)$/i.test(mode) ? 'nr' : null;
    for (const group of Array.isArray(ca?.Items) ? ca.Items : []) {
        for (const cell of Array.isArray(group?.CACells) ? group.CACells : []) {
            if (!cell || typeof cell !== 'object') continue;
            const type = radioText(cell.Type);
            const band = radioText(cell.Band);
            const arfcn = channel(cell.ARFCN, 3279165);
            const pci = channel(cell.PCI, 1007);
            const frequency = radioText(cell.FrequencyBandwidth);
            const frequencyBandwidth = frequency && /[1-9]/.test(frequency) ? frequency : null;
            if (band === null && arfcn === null && pci === null && frequencyBandwidth === null) continue;
            const radio = h5CarrierRadio(type, band);
            if (singleRadio && radio && radio !== singleRadio) continue;
            carriers.push({
                type, band, radio, arfcn, pci, frequencyBandwidth,
                rssi: number(cell.RSSI, -160, 0), rsrp: number(cell.RSRP, -160, 0),
                rsrq: number(cell.RSRQ, -50, 10), cinr: number(cell.CINR, -50, 100)
            });
        }
    }
    return carriers;
}

export function h5Snapshot(lte, nr, internet) {
    const status = String(internet.Status ?? '').trim().toLowerCase();
    const mode = String(internet.WorkMode ?? '').trim().toUpperCase();
    const lteOnly = ['LTE', '4G', 'LTE ONLY'].includes(mode);
    const sa = ['SA', '5G SA'].includes(mode);
    const nsa = ['NSA', '5G NSA'].includes(mode);
    // The dashboard can retain the last cell of a radio that is no longer active.
    if (sa) lte = {};
    if (lteOnly) nr = {};
    let eci = cellId(lte.ECI, 28);
    if (eci === null) {
        const split = /^CELL ID:\s*([\da-f]{1,5})-(\d{1,3})\s+PLMN:\s*\d{5,6}$/i.exec(lte.ECGI);
        if (split && Number(split[2]) < 256) eci = String(parseInt(split[1], 16) * 256 + Number(split[2]));
    }
    if (eci === null && (lteOnly || nsa)) eci = cellId(internet.ECellId, 28);
    const nci = cellId(nr.NCI, 36);
    const disconnected = ['disconnected', 'disconnect', 'not connect', 'not connected'].includes(status);
    const connecting = ['connecting', 'registering', 'searching', 'attaching'].includes(status);
    const state = disconnected ? 'disconnected' : connecting ? 'connecting' :
        (status === 'connected' || (!status && (eci !== null || nci !== null)) ? 'connected' : 'error');
    if (state !== 'connected') {
        return { state, operator: null, mode: null, carriers: [], lte: {}, nr: {} };
    }
    const ltePlmn = plmn(lte.PLMN), nrPlmn = plmn(nr.NR_PLMN);
    return {
        state, operator: operatorByPlmn[ltePlmn ?? nrPlmn] ?? null,
        mode: lteOnly || sa || nsa || mode === '5G' ? mode : null, band: band(internet.Band), carriers: [],
        lte: { eci, pci: channel(lte.PCI, 503), plmn: ltePlmn, band: band(lte.Band) ?? (lteOnly ? band(internet.Band) : null), tac: tac(lte.TAC) },
        nr: { nci, pci: channel(nr.NR_PCI, 1007), plmn: nrPlmn, band: band(nr.NR_Band) ?? (sa ? band(internet.Band) : null), tac: tac(nr.NR_TAC) },
        rsrp: number(internet.RSRP, -160, 0), rsrq: number(internet.RSRQ, -50, 5), sinr: number(internet.SINR, -50, 70)
    };
}

export function createDirectH5({ address = '192.168.0.1' } = {}) {
    if (!isPrivateH5Address(address)) throw failure('device');
    const base = 'http://' + address;
    let session = null;
    let lifetime = new AbortController();

    function clear() {
        session = null;
        lifetime.abort();
        lifetime = new AbortController();
    }

    async function request(path, { payload, authorization, html = false } = {}) {
        const controller = new AbortController();
        const current = lifetime.signal;
        const cancel = () => controller.abort();
        const timeout = setTimeout(cancel, 7000);
        current.addEventListener('abort', cancel, { once: true });
        try {
            const headers = { Accept: html ? 'text/html' : 'application/json' };
            if (payload) headers['Content-Type'] = 'application/json;charset=UTF-8';
            if (authorization) headers.Authorization = authorization;
            const response = await fetch(base + path, {
                method: payload ? 'POST' : 'GET', headers, body: payload ? JSON.stringify(payload) : undefined,
                mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
                cache: 'no-store', signal: controller.signal
            });
            if (html) return { http: response.status, body: await response.text() };
            let body;
            try { body = await response.json(); } catch { throw failure('device'); }
            if (body === null || typeof body !== 'object' || Array.isArray(body)) throw failure('device');
            return { http: response.status, body };
        } catch (error) {
            if (error.code === 'device') throw error;
            throw failure('network');
        } finally {
            clearTimeout(timeout);
            current.removeEventListener('abort', cancel);
        }
    }

    async function probe() {
        const page = await request('/', { html: true });
        if (page.http !== 200 || !/<title>\s*greenpacket\s*<\/title>/i.test(page.body)) throw failure('device');
        const product = await request('/web/v1/startup/productinfo');
        if (product.http !== 200 || Number(product.body.code) !== 200 || Number(product.body.data?.ProductType) !== 2) throw failure('device');
    }

    async function login(username, password) {
        if (typeof username !== 'string' || !username.trim() || username.length > 128 ||
            typeof password !== 'string' || !password || password.length > 512) throw failure('auth_failed');
        clear();
        const current = lifetime;
        await probe();
        if (current !== lifetime) throw failure('network');
        const { http, body } = await request('/web/v1/user/login', { payload: { username: username.trim(), password } });
        if (current !== lifetime) throw failure('network');
        if ([401, 403, 429].includes(http) || (http === 200 && Number(body.code) !== 200)) throw failure('auth_failed');
        const token = body.data?.Authorization;
        if (http !== 200 || typeof token !== 'string' || !token.trim() || !/^[\x20-\x7e]{1,8192}$/.test(token)) throw failure('device');
        const owner = { token, pending: Promise.resolve(), writing: false };
        session = owner;
        if (body.data.userrole === 'admin') {
            owner.bandLock = createBandLockClient(async (path, payload) => {
                const response = await authenticated(owner, path, payload);
                const code = Number(response.body.code);
                if (response.http === 401 || code === 401) throw failure('needs_credentials');
                if ([403, 404].includes(response.http) || [403, 404].includes(code)) throw failure('lock_unavailable');
                if (response.http !== 200 || code !== 200) throw failure('error');
                return response.body.data;
            });
        }
    }

    async function authenticated(owner, path, payload) {
        if (owner !== session) throw failure('needs_credentials');
        const response = await request(path, { authorization: owner.token, payload });
        if (owner !== session) throw failure('needs_credentials');
        return response;
    }

    // Keep dashboard reads out of the interval between a band write and its verified readback.
    async function enqueue(operation) {
        const owner = session;
        if (!owner) throw failure('needs_credentials');
        const result = owner.pending.then(() => {
            if (owner !== session) throw failure('needs_credentials');
            return operation(owner);
        });
        owner.pending = result.catch(() => {});
        return result;
    }

    async function read(path, owner) {
        const { http, body } = await authenticated(owner, '/web/v1/dashboard/' + path);
        if ([401, 403].includes(http) || [401, 403].includes(Number(body.code))) {
            if (owner === session) clear();
            throw failure('needs_credentials');
        }
        if (http === 404 && path.startsWith('radio/')) return {};
        if (http !== 200 || Number(body.code) !== 200 || !body.data || typeof body.data !== 'object') throw failure('error');
        return body.data;
    }

    async function status(owner) {
        // Sequential reads match the stock UI and avoid crowding the modem.
        const lte = await read('radio/nsacellinfo', owner);
        const nr = await read('radio/nrcellinfo', owner);
        const internet = await read('internetinfo', owner);
        const snapshot = h5Snapshot(lte, nr, internet);
        if (snapshot.state === 'connected') {
            // This optional table is absent on some accounts/firmware releases.
            // A rejected CA read must not clear a working dashboard session.
            try {
                const { http, body } = await authenticated(owner, '/web/v1/dashboard/radio/cainfo');
                if (http === 200 && Number(body.code) === 200) snapshot.carriers = h5Carriers(body.data, snapshot.mode);
            } catch {
                // The completed serving-cell reads are still valid.
            }
        }
        if (owner !== session) throw failure('needs_credentials');
        return snapshot;
    }
    function bandSession() {
        if (!session) throw failure('needs_credentials');
        if (!session.bandLock) throw failure('lock_unavailable');
        if (session.writing) throw failure('lock_busy');
        return session;
    }
    async function readBandLock(radio) {
        const owner = bandSession();
        return enqueue(() => owner.bandLock.readBandLock(radio));
    }
    async function applyBandLock(snapshot, desired, beforeWrite) {
        const owner = bandSession();
        owner.writing = true;
        try {
            return await enqueue(() => {
                if (globalThis.navigator?.locks) {
                    return navigator.locks.request('btsmapa-band-lock:' + address, { ifAvailable: true }, lock => {
                        if (!lock) throw failure('lock_busy');
                        return owner.bandLock.applyBandLock(snapshot, desired, beforeWrite);
                    });
                }
                return owner.bandLock.applyBandLock(snapshot, desired, beforeWrite);
            });
        } finally {
            owner.writing = false;
        }
    }
    return { probe, login, status: () => enqueue(status), clear, readBandLock, applyBandLock };
}
