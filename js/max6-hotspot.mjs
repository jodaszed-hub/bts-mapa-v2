// The QR fragment is consumed only by this deployment. The shared key never travels in a request.
const publicMap = location.origin === 'https://jodaszed-hub.github.io' &&
    ['/bts-mapa-v2/', '/bts-mapa-v2/index.html'].includes(location.pathname);
const store = 'btsmapa.max6.wifi.v1';
const requestLabel = 'bts-max6/1/request';
const responseLabel = 'bts-max6/1/response';
const utf8 = new TextEncoder();

function encode(bytes) {
    let result = '';
    for (const byte of new Uint8Array(bytes)) result += String.fromCharCode(byte);
    return btoa(result).replaceAll('=', '').replaceAll('+', '-').replaceAll('/', '_');
}
function decode(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > 200000) throw Error();
    const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
    if (encode(bytes) !== value) throw Error();
    return bytes;
}
function parse(raw) {
    const match = /^(\d{1,3}(?:\.\d{1,3}){3})~([\w-]{43})$/.exec(raw || '');
    if (!match) return null;
    const parts = match[1].split('.').map(Number);
    if (parts.some(n => n > 255) || parts.join('.') !== match[1] ||
        !(parts[0] === 10 || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
          (parts[0] === 192 && parts[1] === 168))) return null;
    try {
        const bytes = decode(match[2]);
        if (bytes.length === 32) return { address: match[1], bytes };
    } catch {}
    return null;
}

let pairing = null;
let invalidQr = false;
function acceptFragment() {
    const hash = location.hash;
    history.replaceState(history.state, '', location.pathname + location.search);
    if (publicMap) {
        try { sessionStorage.removeItem(store); } catch {}
        const raw = hash.startsWith('#max6pair=') ? hash.slice(10) : '';
        pairing = parse(raw);
        invalidQr = !pairing;
        if (pairing) { try { sessionStorage.setItem(store, raw); } catch {} }
    }
}
if (location.hash.startsWith('#max6pair')) acceptFragment();
else if (publicMap) {
    try { pairing = parse(sessionStorage.getItem(store)); } catch {}
}

window.addEventListener('hashchange', () => {
    if (!location.hash.startsWith('#max6pair')) return;
    acceptFragment();
    // Rebuild the editor and stop pending requests bound to a previous pairing.
    location.reload();
});

export const desktopReader = location.hostname === '127.0.0.1' &&
    Boolean(document.querySelector('meta[name="bts-max6-local"][content="1"]'));
export const usingHotspot = () => Boolean(pairing);
export const invalidPairing = () => invalidQr;
const invalidConnection = 'Spárování se nepodařilo ověřit. Naskenujte nový QR kód z mapy na počítači.';
export function forgetHotspot() {
    pairing = null;
    invalidQr = false;
    try { sessionStorage.removeItem(store); } catch {}
}

async function derive(bytes) {
    const base = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey']);
    const key = (label, usage) => crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: utf8.encode(label) },
        base, { name: 'AES-GCM', length: 256 }, false, [usage]);
    return Promise.all([key(requestLabel, 'encrypt'), key(responseLabel, 'decrypt')]);
}

export async function hotspotRpc(op, args, signal) {
    const session = pairing;
    if (!session) throw Error(invalidConnection);
    session.keys ??= derive(session.bytes);
    const [requestKey, responseKey] = await session.keys;
    const id = encode(crypto.getRandomValues(new Uint8Array(16)));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const payload = utf8.encode(JSON.stringify({ id, t: Math.floor(Date.now() / 1000), op, args }));
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode(requestLabel) }, requestKey, payload);
    if (pairing !== session) throw Error(invalidConnection);
    const response = await fetch('http://' + session.address + ':8767/v1/rpc', {
        method: 'POST', mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        targetAddressSpace: 'local', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ iv: encode(iv), data: encode(sealed) }), signal,
    });
    if (!response.ok) throw Error(invalidConnection);
    const envelope = await response.json();
    let reply;
    try {
        const answerIV = decode(envelope.iv);
        if (answerIV.length !== 12) throw Error();
        const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: answerIV,
            additionalData: utf8.encode(responseLabel + '/' + id) }, responseKey, decode(envelope.data));
        reply = JSON.parse(new TextDecoder().decode(clear));
        if (!Number.isInteger(reply.status) || reply.status < 200 || reply.status > 599 ||
            !reply.data || typeof reply.data !== 'object' || pairing !== session) throw Error();
    } catch { throw Error(invalidConnection); }
    return new Response(JSON.stringify(reply.data), { status: reply.status, headers: { 'Content-Type': 'application/json' } });
}

export function mountHotspotLogin(host, connected, busy) {
    const controller = new AbortController();
    const form = document.createElement('form');
    form.innerHTML = '<label>Uživatelské heslo této MAX6<input type="password" autocomplete="off" maxlength="512" required placeholder="U nové MAX6 ze štítku"></label>' +
        '<label hidden><input type="checkbox"> Zprovoznit novou MAX6 a přijmout smlouvu výrobce.</label>' +
        '<small hidden>Heslo ze štítku zůstane přihlašovacím heslem. Volitelné aktualizace a sdílení se přeskočí.</small>' +
        '<button type="submit">Připojit</button>';
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    const retry = document.createElement('button');
    retry.type = 'button'; retry.textContent = 'Načíst přihlášení znovu';
    const password = form.querySelector('[type=password]');
    const setup = form.querySelector('[type=checkbox]');
    const submit = form.querySelector('button');
    let ticket;
    let submitting = false;
    async function requestForm(message = '') {
        form.hidden = true; retry.hidden = true; ticket = null;
        status.textContent = message || 'Načítám přihlášení…';
        try {
            const response = await hotspotRpc('login-form', {}, controller.signal);
            const data = await response.json();
            if (!response.ok || typeof data.nonce !== 'string' || !data.nonce || typeof data.factory !== 'boolean')
                throw Error(data.message || 'Čtečka nevrátila přihlašovací formulář.');
            if (controller.signal.aborted) return;
            ticket = data;
            setup.parentElement.hidden = !data.factory; form.querySelector('small').hidden = !data.factory;
            setup.checked = false; setup.required = data.factory;
            form.hidden = false; submit.disabled = false; status.textContent = message;
        } catch (e) {
            if (controller.signal.aborted) return;
            status.textContent = e instanceof TypeError ? 'Telefon se nespojil se čtečkou na Wi-Fi.' : e.message;
            retry.hidden = false;
        }
    }
    form.addEventListener('submit', async e => {
        e.preventDefault();
        if (submitting || !ticket || !password.value) return;
        submitting = true; submit.disabled = true; busy(true);
        const data = { nonce: ticket.nonce, password: password.value, setup: ticket.factory && setup.checked };
        password.value = ''; ticket = null;
        let done = false;
        try {
            const response = await hotspotRpc('login', data, controller.signal);
            if (!response.ok) throw Error((await response.json()).message || 'Přihlášení se nezdařilo.');
            if (!controller.signal.aborted) { done = true; connected(); }
        } catch (e) {
            if (!controller.signal.aborted) await requestForm(e instanceof TypeError ? 'Telefon se nespojil se čtečkou na Wi-Fi.' : e.message);
        } finally {
            submitting = false;
            if (!done && !controller.signal.aborted) busy(false);
        }
    });
    retry.addEventListener('click', () => requestForm());
    host.replaceChildren(status, form, retry);
    requestForm();
    return () => { controller.abort(); password.value = ''; host.replaceChildren(); };
}
