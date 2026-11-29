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
const local = Boolean(document.querySelector('meta[name="bts-max6-local"][content="1"]')) &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
element('max6-public').hidden = local;
element('max6-local').hidden = !local;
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

async function findReader() {
    if (local || !connection.open) return;
    probe?.abort();
    const controller = new AbortController();
    probe = controller;
    const hint = element('max6-hint');
    const help = element('max6-help');
    const reader = localMapUrl();
    element('max6-local-map').href = reader.href;
    help.hidden = true;
    hint.textContent = 'Hledám místní čtečku MAX6…';
    const timer = setTimeout(() => controller.abort(), 20000);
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
        hint.textContent = 'Mapa se nespojila s místní čtečkou. Spusťte čtečku na tomto zařízení a povolte mapě přístup k místní síti.';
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
    removeLogin = mountMax6Login(host, () => {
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
    return local && (connection.open || tracking) && !document.hidden && !signingIn && !settingsBusy;
}

async function poll() {
    if (!visible() || request) return;
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
        const result = await fetch('/api/max6/status', {
            cache: 'no-store', mode: 'same-origin', redirect: 'error', signal: controller.signal,
        });
        if (!result.ok) throw new Error('reader');
        const snapshot = await result.json();
        if (!snapshot || typeof snapshot.state !== 'string') throw new Error('status');
        if (request === controller && visible()) render(snapshot);
    } catch {
        if (request === controller && visible()) render({ state: 'error' });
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
        if (local) {
            if (!tracking) stateText.textContent = 'Načítám MAX6…';
            poll();
        } else findReader();
    } else if (local) {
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
element('max6-close').addEventListener('click', close);
element('max6-local-map').addEventListener('click', event => {
    event.currentTarget.href = localMapUrl().href;
});
element('max6-retry').addEventListener('click', findReader);
element('h5-connect').addEventListener('click', () => {
    if (local && tracking) stopTracking();
    connection.open = false;
});
document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && connection.open) {
        event.preventDefault();
        close();
    }
});
window.addEventListener('max6-site', event => {
    if (!local || !identity) return;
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
    if (!local) return;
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
