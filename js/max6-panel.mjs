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
const form = element('max6-direct-login');
const password = element('max6-password');
const hint = element('max6-hint');
const readerState = element('max6-reader-state');
const fallback = element('max6-fallback');
const retryDirect = element('max6-retry-direct');
let directSession;
let directAttempt;
let modesRequest;
let modesNeedRefresh = false;
let openSettingsAfterLogin = false;
const handset = navigator.userAgentData?.mobile || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 0 && matchMedia('(pointer: coarse)').matches);
function showTransport() {
    element('max6-public').hidden = Boolean(readerActive() || directSession);
    element('max6-local').hidden = !readerActive() && !directSession;
    element('max6-reader-option').hidden = readerActive();
    element('max6-direct-settings').hidden = !directSession;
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

function openPublicPanel() {
    readerState.textContent = '';
    checkDirect();
    if (!handset) findReader();
}

function directError(error) {
    const auth = error.code === 'auth_failed';
    form.hidden = !auth;
    fallback.hidden = false;
    retryDirect.hidden = auth;
    if (error.code === 'setup') hint.textContent = 'Nová MAX6 vyžaduje první nastavení. Dokončete ho ve správě antény.';
    else if (error.code === 'unavailable') hint.textContent = 'Mapa ze sítě MAX6 nezískala odpověď. Na Wi-Fi antény můžete otevřít její správu.';
    else hint.textContent = error.code ? error.message : 'Přímé spojení se nepodařilo ověřit.';
}

async function checkDirect() {
    if (directAttempt || directSession || readerActive() || !connection.open) return;
    const controller = new AbortController();
    directAttempt = controller;
    form.hidden = true;
    password.value = '';
    fallback.hidden = false;
    retryDirect.hidden = true;
    hint.textContent = 'Ověřuji dostupnost MAX6…';
    try {
        const { probeMax6 } = await import('./max6-direct.mjs?v=29');
        const model = await probeMax6({ signal: controller.signal });
        if (directAttempt !== controller || !connection.open) return;
        if (model.factoryDefault) {
            directError({ code: 'setup' });
        } else {
            hint.textContent = 'MAX6 nalezena.';
            fallback.hidden = true;
            form.hidden = false;
        }
    } catch (error) {
        if (directAttempt === controller && connection.open) directError(error);
    } finally {
        if (directAttempt === controller) directAttempt = null;
    }
}

async function findReader() {
    if (readerActive() || !connection.open) return;
    probe?.abort();
    const controller = new AbortController();
    probe = controller;
    const reader = localMapUrl();
    readerState.textContent = 'Hledám místní čtečku MAX6…';
    const timer = setTimeout(() => controller.abort(), handset ? 4000 : 20000);
    try {
        const result = await fetch(new URL('/api/max6/ready', reader), {
            credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
            redirect: 'error', mode: 'cors', signal: controller.signal,
        });
        const ready = result.ok && await result.json();
        if (ready?.reader !== 'bts-max6' || ready.inlineLogin !== true) throw new Error('reader');
        if (probe !== controller || !connection.open) return;
        cancelDirectAttempt();
        await releaseDirectSession();
        if (probe !== controller || !connection.open) return;
        location.assign(localMapUrl().href);
    } catch {
        if (probe !== controller || !connection.open) return;
        readerState.textContent = 'Místní čtečka neodpovídá. Ověřte, že běží na tomto zařízení.';
    } finally {
        clearTimeout(timer);
        if (probe === controller) probe = null;
    }
}

function cancelReaderProbe() {
    probe?.abort();
    probe = null;
    readerState.textContent = '';
}

function cancelDirectAttempt() {
    directAttempt?.abort();
    directAttempt = null;
    password.value = '';
    form.querySelector('button').disabled = false;
}

async function logout(session) {
    try { await session.logout(); } catch { /* The antenna may already be offline. */ }
}

async function releaseDirectSession() {
    const previous = directSession;
    directSession = null;
    modesRequest?.abort();
    modesRequest = null;
    modesNeedRefresh = false;
    element('max6-direct-modes').textContent = '';
    showTransport();
    if (previous) {
        stopTracking();
        await logout(previous);
    }
}

async function readDirectModes(session) {
    const controller = new AbortController();
    modesRequest?.abort();
    modesRequest = controller;
    modesNeedRefresh = false;
    const modes = element('max6-direct-modes');
    modes.textContent = 'Načítám nastavení z antény…';
    try {
        const result = await session.bandModes({ signal: controller.signal });
        if (modesRequest !== controller) return;
        const label = mode => mode === 'auto' ? 'automatický výběr' : 'uzamčení zapnuté';
        modes.textContent = '4G LTE · ' + label(result.lte) + ' / 5G NR · ' + label(result.nr);
    } catch {
        if (modesRequest === controller) modes.textContent = 'Nastavení pásem se pro toto přihlášení nepodařilo načíst.';
    } finally {
        if (modesRequest === controller) modesRequest = null;
    }
}

password.addEventListener('focus', cancelReaderProbe);
password.addEventListener('input', cancelReaderProbe);
form.addEventListener('submit', async event => {
    event.preventDefault();
    if (form.hidden || directAttempt || directSession || readerActive() || !connection.open || !password.value) return;
    cancelReaderProbe();
    const controller = new AbortController();
    directAttempt = controller;
    const value = password.value;
    password.value = '';
    form.querySelector('button').disabled = true;
    hint.textContent = 'Ověřuji MAX6 a přihlašuji…';
    try {
        const { loginMax6 } = await import('./max6-direct.mjs?v=29');
        const session = await loginMax6(value, { signal: controller.signal });
        if (directAttempt !== controller || !connection.open) {
            await logout(session);
            return;
        }
        directSession = session;
        showTransport();
        render(session.snapshot);
        readDirectModes(session);
        timer = setTimeout(poll, 3000);
    } catch (error) {
        if (directAttempt !== controller) return;
        directError(error);
    } finally {
        if (directAttempt === controller) {
            directAttempt = null;
            form.querySelector('button').disabled = false;
        }
    }
});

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
        openSettingsAfterLogin = true;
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
    if (openSettingsAfterLogin && (connected || snapshot.state === 'disconnected') &&
        connection.open && !element('max6-bands-host').hidden) {
        openSettingsAfterLogin = false;
        if (element('max6-bands-editor').hidden) element('max6-bands-toggle').click();
    }
}

function visible() {
    return (readerActive() || directSession) && (connection.open || tracking) && !document.hidden && !signingIn && !settingsBusy;
}

async function poll() {
    if (!visible() || request) return;
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
        if (directSession) {
            const snapshot = await directSession.status({ signal: controller.signal });
            if (request === controller && visible()) {
                render(snapshot);
                if (modesNeedRefresh && connection.open) readDirectModes(directSession);
            }
            return;
        }
        const result = usingHotspot() ? await hotspotRpc('status', {}, controller.signal) : await fetch('/api/max6/status', {
            cache: 'no-store', mode: 'same-origin', redirect: 'error', signal: controller.signal,
        });
        if (usingHotspot() && result.status === 429) return;
        if (!result.ok) throw new Error('reader');
        const snapshot = await result.json();
        if (!snapshot || typeof snapshot.state !== 'string') throw new Error('status');
        if (request === controller && visible()) render(snapshot);
    } catch (error) {
        if (request !== controller || !visible()) return;
        if (directSession && error.code === 'session') {
            releaseDirectSession();
            if (connection.open) checkDirect();
        } else if (directSession) {
            render({ state: 'error', message: 'Spojení s MAX6 bylo přerušeno. Ověřte připojení k Wi-Fi antény.' });
            modesRequest?.abort();
            modesRequest = null;
            modesNeedRefresh = true;
            element('max6-direct-modes').textContent = 'Čekám na obnovení spojení s anténou.';
        } else render({ state: 'error', message: usingHotspot()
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
    openSettingsAfterLogin = false;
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
        if (readerActive() || directSession) {
            if (directSession) readDirectModes(directSession);
            if (!tracking) stateText.textContent = 'Načítám MAX6…';
            poll();
        } else openPublicPanel();
    } else if (readerActive() || directSession) {
        cancelReaderProbe();
        openSettingsAfterLogin = false;
        if (tracking) {
            details.open = false;
            if (!element('max6-bands-editor').hidden) element('max6-bands-toggle').click();
            poll();
        } else stopTracking();
    } else {
        cancelReaderProbe();
        cancelDirectAttempt();
        hint.textContent = 'Připojte se k Wi-Fi s anténou MAX6.';
    }
});
element('max6-forget').addEventListener('click', () => {
    forgetHotspot();
    settingsBusy = false;
    stopTracking();
    showTransport();
    if (connection.open) openPublicPanel();
});
element('max6-close').addEventListener('click', close);
element('max6-find-reader').addEventListener('click', findReader);
retryDirect.addEventListener('click', () => {
    cancelReaderProbe();
    checkDirect();
});
element('h5-connect').addEventListener('click', () => {
    cancelReaderProbe();
    cancelDirectAttempt();
    releaseDirectSession();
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
    if ((!readerActive() && !directSession) || !identity) return;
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
    cancelReaderProbe();
    cancelDirectAttempt();
    releaseDirectSession();
    hint.textContent = 'Připojte se k Wi-Fi s anténou MAX6.';
});
window.addEventListener('pageshow', event => {
    if (visible()) poll();
    else if (event.persisted && connection.open && !readerActive()) openPublicPanel();
});
if (new URLSearchParams(location.search).get('max6') === '1') connection.open = true;
