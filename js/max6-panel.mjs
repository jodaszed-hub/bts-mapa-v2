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
const mobile = navigator.userAgentData?.mobile === true || /Android|iPhone|iPod|iPad|Mobile/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
element('max6-public').hidden = local;
element('max6-local').hidden = !local;
element('max6-reader-link').hidden = local || mobile;
if (!local && !mobile) {
    element('max6-hint').textContent = 'Na počítači připojeném k MAX6 otevřete místní čtečku. V mapě ukáže živý signál a pásma.';
    element('max6-gateway').classList.remove('max6-action');
}
element('max6-close').hidden = false;

const stateText = element('max6-state');
const site = element('max6-site');
const details = element('max6-details');
const linesView = element('max6-lines');
let timer;
let request;
let identity = '';
let previousLines = '';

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
    const lines = Array.isArray(snapshot.lines) ? snapshot.lines.filter(line => typeof line === 'string') : [];
    const names = connected ? bandNames(lines) : [];
    const messages = {
        connected: ['Připojeno', ...names].join(' · '),
        needs_credentials: 'Zadejte heslo ze štítku připojené MAX6.',
        unavailable: 'Připojte MAX6 k počítači a ověřte spojení s anténou.',
        disconnected: 'MAX6 momentálně nehlásí připojení k mobilní síti.',
        error: 'Místní čtečka neodpovídá. Další pokus proběhne automaticky.',
    };
    const description = connected ? messages.connected : snapshot.message || messages[snapshot.state] || messages.error;
    if (stateText.textContent !== description) stateText.textContent = description;
    const nextIdentity = connected && snapshot.nci ? [snapshot.plmn, snapshot.nci].join('/') : '';
    if (!nextIdentity || nextIdentity !== identity) clearSite();
    identity = nextIdentity;
    const setup = element('max6-setup');
    setup.hidden = snapshot.state !== 'needs_credentials';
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
    return local && connection.open && !document.hidden;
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
            stateText.textContent = 'Načítám MAX6…';
            poll();
        }
    } else if (local) {
        clearSite();
        details.open = false;
        details.hidden = true;
        element('max6-setup').hidden = true;
        dispatch({ state: 'closed' });
    }
});
element('max6-close').addEventListener('click', close);
element('h5-connect').addEventListener('click', () => { connection.open = false; });
document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && connection.open) {
        event.preventDefault();
        close();
    }
});
window.addEventListener('max6-site', event => {
    if (!local || !connection.open || !identity) return;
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
document.addEventListener('visibilitychange', () => {
    pause();
    if (visible()) poll();
});
window.addEventListener('pagehide', pause);
window.addEventListener('pageshow', () => { if (visible()) poll(); });
if (new URLSearchParams(location.search).get('max6') === '1') connection.open = true;
