import { desktopReader, usingHotspot, forgetHotspot, hotspotRpc, mountHotspotLogin } from './max6-hotspot.mjs?v=26';
import { mountMax6Login } from './max6-login.mjs?v=22';

// This panel also works while the basemap and the station index are loading.
function bandNames(lines) {
    const start = lines.indexOf('Připojené frekvence');
    if (start === -1) return [];
    const names = new Set();
    for (const line of lines.slice(start + 1)) {
        if (!line.startsWith(' ')) break;
        const band = line.trim().match(/^(?:(?:PCC|SCC) · )?([Bn]\d+)\b/);
        if (band) names.add(band[1]);
    }
    return [...names];
}

const element = id => document.getElementById(id);
const connection = element('max6-connection');
const readerActive = () => desktopReader || usingHotspot();
const androidMap = location.origin === 'https://jodaszed-hub.github.io' &&
    ['/bts-mapa-v2/', '/bts-mapa-v2/index.html'].includes(location.pathname) &&
    (navigator.userAgentData?.platform === 'Android' || /Android/i.test(navigator.userAgent));
const installUrl = 'https://jodaszed-hub.github.io/bts-mapa-v2/?max6=1&android=setup';
const androidIntent = 'intent://connect/#Intent;scheme=btsmapa;package=cz.btsmapa.reader;S.browser_fallback_url=' +
    encodeURIComponent(installUrl) + ';end';
const androidInstall = androidMap && new URLSearchParams(location.search).get('android') === 'setup';
const handset = navigator.userAgentData?.mobile || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 0 && matchMedia('(pointer: coarse)').matches);
function showTransport() {
    element('max6-public').hidden = readerActive();
    element('max6-local').hidden = !readerActive();
    element('max6-forget').hidden = !usingHotspot();
}
showTransport();
element('max6-close').hidden = false;

const stateText = element('max6-state');
const site = element('max6-site');
const details = element('max6-details');
const linesView = element('max6-lines');
let timer;
let request;
let identity = '';
let previousLines = '';
let removeLogin;
let signingIn = false;
let tracking = false;
let settingsBusy = false;
let probe;

function localMapUrl() {
    const reader = new URL('http://127.0.0.1:8766/?max6=1');
    const operator = document.querySelector('#operator-switcher [aria-pressed="true"]')?.dataset.operator;
    const linked = new URLSearchParams(location.search);
    if (operator === 'o2' || operator === 'tmobile') reader.searchParams.set('operator', operator);
    if (linked.get('operator') === operator && linked.has('bts')) reader.searchParams.set('bts', linked.get('bts'));
    return reader;
}

const unavailablePhone = 'MAX6 se z tohoto telefonu nepodařilo načíst. Mapu a polohu GPS můžete používat dál.';

async function findReader() {
    if (readerActive() || !connection.open) return;
    probe?.abort();
    const controller = new AbortController();
    probe = controller;
    const hint = element('max6-hint');
    const help = element('max6-help');
    const reader = localMapUrl();
    element('max6-local-map').href = reader.href;
    element('max6-local-map').hidden = handset;
    element('max6-usb-map').href = reader.href;
    element('max6-usb-map').hidden = !handset;
    element('max6-phone-help').hidden = !handset;
    element('max6-connection-help').open = false;
    help.hidden = true;
    if (androidMap) {
        element('max6-android').hidden = false;
        element('max6-open-app').href = androidIntent;
        hint.textContent = androidInstall ? 'Při prvním použití nainstalujte čtečku a otevřete ji. Příště ji spustí tlačítko MAX6.' :
            'Otevírám čtečku MAX6. Při prvním použití ji nainstalujte do telefonu.';
        probe = null;
        return;
    }
    hint.textContent = handset ? 'Připojuji MAX6…' : 'Hledám místní čtečku MAX6…';
    const timer = setTimeout(() => controller.abort(), handset ? 4000 : 20000);
    try {
        const result = await fetch(new URL('/api/max6/ready', reader), {
            credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
            redirect: 'error', mode: 'cors', signal: controller.signal,
        });
        const ready = result.ok && await result.json();
        if (ready?.reader !== 'bts-max6' || ready.inlineLogin !== true) throw new Error('reader');
        if (probe !== controller || !connection.open) return;
        location.assign(localMapUrl().href);
    } catch {
        if (probe !== controller || !connection.open) return;
        hint.textContent = handset ? unavailablePhone : 'Mapa se nespojila s místní čtečkou. Spusťte čtečku na tomto zařízení a povolte mapě přístup k místní síti.';
        help.hidden = false;
    } finally {
        clearTimeout(timer);
        if (probe === controller) probe = null;
    }
}

function hideLogin() {
    removeLogin?.();
    removeLogin = null;
    signingIn = false;
    element('max6-login-host').hidden = true;
}

function showLogin() {
    if (removeLogin) return;
    const host = element('max6-login-host');
    host.hidden = false;
    const mount = usingHotspot() ? mountHotspotLogin : mountMax6Login;
    removeLogin = mount(host, () => {
        hideLogin();
        pause();
        tracking = true;
        stateText.textContent = 'Načítám měření…';
        poll();
    }, busy => {
        signingIn = busy;
        pause();
        if (busy) stateText.textContent = 'Připojuji MAX6…';
        else poll();
    });
}

function clearSite() {
    identity = '';
    site.hidden = true;
    site.textContent = '';
}

function dispatch(snapshot) {
    window.dispatchEvent(new CustomEvent('max6-status', { detail: snapshot }));
}

function render(snapshot) {
    const connected = snapshot.state === 'connected';
    if (connected || snapshot.state === 'disconnected') tracking = true;
    else if (snapshot.state === 'needs_credentials' || snapshot.state === 'unavailable') tracking = false;
    const lines = Array.isArray(snapshot.lines) ? snapshot.lines.filter(line => typeof line === 'string') : [];
    const names = connected ? bandNames(lines) : [];
    const messages = {
        connected: ['Připojeno', ...names].join(' · '),
        needs_credentials: '',
        unavailable: 'Připojte MAX6 k počítači a ověřte spojení s anténou.',
        disconnected: 'MAX6 momentálně nehlásí připojení k mobilní síti.',
        error: 'Místní čtečka neodpovídá. Další pokus proběhne automaticky.',
    };
    const description = connected ? messages.connected : snapshot.message || (messages[snapshot.state] ?? messages.error);
    if (stateText.textContent !== description) stateText.textContent = description;
    const nextIdentity = connected && snapshot.nci ? [snapshot.plmn, snapshot.nci].join('/') : '';
    if (!nextIdentity || nextIdentity !== identity) clearSite();
    identity = nextIdentity;
    if (snapshot.state === 'needs_credentials' && connection.open) showLogin();
    else hideLogin();
    details.hidden = lines.length === 0;
    if (details.hidden) details.open = false;
    const serialized = JSON.stringify(lines);
    if (serialized !== previousLines) {
        linesView.replaceChildren(...lines.map(line => {
            const row = document.createElement('div');
            row.textContent = line;
            return row;
        }));
        previousLines = serialized;
    }
    dispatch(snapshot);
}

function visible() {
    return readerActive() && (connection.open || tracking) && !document.hidden && !signingIn && !settingsBusy;
}

async function poll() {
    if (!visible() || request) return;
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
        const result = usingHotspot() ? await hotspotRpc('status', {}, controller.signal) : await fetch('/api/max6/status', {
            cache: 'no-store', mode: 'same-origin', redirect: 'error', signal: controller.signal,
        });
        if (usingHotspot() && result.status === 429) return;
        if (!result.ok) throw new Error('reader');
        const snapshot = await result.json();
        if (!snapshot || typeof snapshot.state !== 'string') throw new Error('status');
        if (request === controller && visible()) render(snapshot);
    } catch (error) {
        if (request === controller && visible()) render({ state: 'error', message: usingHotspot()
            ? (error instanceof TypeError || error.name === 'AbortError'
                ? 'Telefon se nespojil se čtečkou. Připojte se k Wi-Fi počítače a povolte přístup k místní síti.'
                : error.message) : undefined });
    } finally {
        clearTimeout(timeout);
        if (request === controller) {
            request = null;
            if (visible()) timer = setTimeout(poll, 3000);
        }
    }
}

function pause() {
    clearTimeout(timer);
    request?.abort();
    request = null;
}

function close() {
    connection.open = false;
    element('max6-connect').focus({ preventScroll: true });
}

function stopTracking() {
    tracking = false;
    pause();
    clearSite();
    hideLogin();
    details.open = false;
    details.hidden = true;
    dispatch({ state: 'closed' });
}

connection.addEventListener('toggle', () => {
    element('max6-connect').setAttribute('aria-expanded', String(connection.open));
    pause();
    if (connection.open) {
        const h5 = element('h5-panel');
        if (h5 && !h5.hidden) {
            element('h5-close').click();
            element('max6-connect').focus({ preventScroll: true });
        }
        if (readerActive()) {
            if (!tracking) stateText.textContent = 'Načítám MAX6…';
            poll();
        } else findReader();
    } else if (readerActive()) {
        if (tracking) {
            details.open = false;
            if (!element('max6-bands-editor').hidden) element('max6-bands-toggle').click();
            poll();
        } else stopTracking();
    } else {
        probe?.abort();
        probe = null;
    }
});
element('max6-forget').addEventListener('click', () => {
    forgetHotspot();
    stopTracking();
    showTransport();
    if (connection.open) findReader();
});
element('max6-connect').addEventListener('click', event => {
    if (!androidMap || readerActive() || connection.open || !event.isTrusted) return;
    // Android requires a user gesture to open another app. The web fallback never relaunches on load.
    event.preventDefault();
    connection.open = true;
    location.assign(androidIntent);
});
element('max6-close').addEventListener('click', close);
for (const id of ['max6-local-map', 'max6-usb-map']) {
    element(id).addEventListener('click', event => { event.currentTarget.href = localMapUrl().href; });
}
element('max6-retry').addEventListener('click', findReader);
element('h5-connect').addEventListener('click', () => {
    if (readerActive() && tracking) stopTracking();
    connection.open = false;
});
document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && connection.open) {
        event.preventDefault();
        close();
    }
});
window.addEventListener('max6-site', event => {
    if (!readerActive() || !identity) return;
    const result = event.detail || {};
    const labels = {
        matched: result.name ? 'BTS · ' + result.name : 'BTS je označená v mapě.',
        unmapped: 'Pro tuto buňku zatím v mapě chybí přesná shoda.',
        ambiguous: 'Této buňce v mapě odpovídá více vysílačů.',
        filtered: 'Pro zobrazení připojené BTS přepněte operátora.',
    };
    const text = labels[result.status] || '';
    if (site.textContent !== text) site.textContent = text;
    site.hidden = !text;
});
window.addEventListener('max6-settings-busy', event => {
    if (!readerActive()) return;
    settingsBusy = event.detail === true;
    if (settingsBusy) pause();
    else if (visible()) poll();
});
document.addEventListener('visibilitychange', () => {
    pause();
    if (visible()) poll();
});
window.addEventListener('pagehide', () => {
    pause();
    probe?.abort();
    probe = null;
});
window.addEventListener('pageshow', () => { if (visible()) poll(); });
if (new URLSearchParams(location.search).get('max6') === '1') connection.open = true;
