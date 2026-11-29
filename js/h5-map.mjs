import { cellIdentity, cellTechnology } from './bts-search.mjs?v=15';
import { h5BandSummary, h5CarrierLabel, h5SignalSummary, h5RadioAllowed, h5VisibleCarriers } from './h5-bands.mjs?v=18';
import { setupH5LockPanel, h5ServingContext } from './h5-lock-panel.mjs?v=12';
import { createH5DeviceLogin } from './h5-device-login.mjs?v=20';
import { createH5PasswordManager } from './h5-passwords.mjs?v=18';

function operatorKey(value) {
    const name = String(value ?? '').normalize('NFKC').toLowerCase().replace(/[ ._-]/g, '');
    if (['o2', 'o2cz', 'o2czechrepublic', '23002'].includes(name)) return 'o2';
    if (['tmobile', 'tmobilecz', 'tmobileczechrepublic', '23001'].includes(name)) return 'tmobile';
    return null;
}

function radioOperator(plmn, operator) {
    if (!plmn || plmn === '-') return operatorKey(operator);
    const network = operatorKey(plmn);
    const reported = operatorKey(operator);
    return reported && reported !== network ? null : network;
}

export function servingCells(snapshot) {
    if (snapshot?.state !== 'connected') return [];
    const cells = [];
    for (const [radio, field, label] of [['lte', 'eci', 'LTE'], ['nr', 'nci', '5G']]) {
        if (!h5RadioAllowed(snapshot.mode, radio)) continue;
        const data = snapshot[radio];
        const raw = data?.[field];
        if (!/^\d+$/.test(raw ?? '')) continue;
        const number = BigInt(raw);
        if (number >= (1n << (radio === 'lte' ? 28n : 36n))) continue;
        cells.push({ radio, label, id: number.toString(), operator: radioOperator(data.plmn, snapshot.operator) });
    }
    if (/^(?:5G\s*)?SA$/i.test(snapshot.mode ?? '')) cells.reverse();
    return cells;
}

export function exactServingSites(sites, cell) {
    return sites.filter(site => site.cells.some(candidate =>
        cellTechnology(candidate) === cell.radio && cellIdentity(candidate).dec === cell.id));
}

const messages = {
    discovering: 'Hledám anténu…',
    unavailable: 'Čekám na připojení antény.',
    ambiguous: 'V síti je více antén H5.',
    needs_credentials: 'Pro první načtení je potřeba přihlášení.',
    auth_failed: 'Přihlášení k anténě se nezdařilo.',
    disconnected: 'Anténa je dostupná. Čekám na připojení k mobilní síti.',
    connecting: 'H5 se připojuje k mobilní síti. Čekám na potvrzení buňky.',
    error: 'Stav antény se nepodařilo načíst.',
};
const wifiHint = 'Mapa i Moje poloha fungují bez H5. Pro zobrazení připojené BTS, pásem a signálu připojte zařízení k Wi-Fi routeru s internetem z H5 a zkuste to znovu.';

export function setupH5Map({ getSites, showSite, onServingChange = () => {} }) {
    const local = !!document.querySelector('meta[name="bts-h5-local"][content="1"]');
    const admin = local && !!document.querySelector('meta[name="bts-h5-admin"][content="1"]');
    document.getElementById('h5-settings').hidden = !admin;
    const button = document.getElementById('h5-connect');
    const refresh = document.getElementById('h5-refresh');
    const panel = document.getElementById('h5-panel');
    const compact = document.getElementById('h5-summary');
    const compactMode = document.getElementById('h5-summary-mode');
    const compactSite = document.getElementById('h5-summary-site');
    const compactAction = document.getElementById('h5-summary-action');
    const closeButton = document.getElementById('h5-close');
    const controls = document.getElementById('h5-controls');
    const smallScreen = window.matchMedia?.('(max-width: 650px), (max-height: 480px)');
    const status = panel.querySelector('[role=status]');
    const actions = panel.querySelector('.h5-sites');
    const carriers = document.getElementById('h5-carriers');
    const updated = document.getElementById('h5-updated');
    const cellChange = document.getElementById('h5-cell-change');
    const setup = document.getElementById('h5-setup');
    const form = document.getElementById('h5-login');
    const submit = form.querySelector('button');
    const passwords = createH5PasswordManager();
    const deviceLogin = createH5DeviceLogin();
    const rememberDevice = document.getElementById('h5-remember-device');
    const rememberDeviceOption = document.getElementById('h5-remember-device-option');
    const unlockDevice = document.getElementById('h5-unlock-device');
    const forgetDevice = document.getElementById('h5-forget-device');
    const useSaved = document.getElementById('h5-use-saved');
    const useManual = document.getElementById('h5-use-manual');
    const manualFields = document.getElementById('h5-manual-fields');
    const forget = document.getElementById('h5-forget');
    const passwordStatus = document.getElementById('h5-password-status');
    const addressForm = document.getElementById('h5-address');
    const more = document.getElementById('h5-more') || addressForm;
    let current = null;
    let timer;
    let lastView = '';
    let lastCarrierList = '';

    function passwordNotice(message = '') {
        if (!passwordStatus) return;
        passwordStatus.textContent = message;
        passwordStatus.hidden = !message;
    }

    function passwordControls(session) {
        const available = Boolean(!local && passwords.supported && session?.verified && useSaved);
        const enabled = available && passwords.enabled(session.address);
        const deviceAvailable = Boolean(!local && deviceLogin.supported && session?.verified && unlockDevice);
        const hasDeviceLogin = deviceAvailable && deviceLogin.has(session.address);
        const hasSavedAccount = hasDeviceLogin || (enabled && !passwords.needsPassword(session.address));
        const savedOnly = Boolean(hasSavedAccount && !session.manual && useManual && manualFields);
        if (rememberDeviceOption) rememberDeviceOption.hidden = !deviceAvailable;
        if (unlockDevice) unlockDevice.hidden = !hasDeviceLogin;
        if (forgetDevice) forgetDevice.hidden = !hasDeviceLogin;
        form.dataset.savedAccount = String(savedOnly);
        if (manualFields) manualFields.hidden = savedOnly;
        if (useManual) useManual.hidden = !savedOnly;
        if (forget) {
            forget.hidden = !available || (enabled && !session.signedIn);
            forget.textContent = enabled ? 'Vypnout správce hesel pro H5' : 'Zapnout správce hesel pro H5';
        }
        if (useSaved) useSaved.hidden = !enabled || (hasDeviceLogin && savedOnly);
        return enabled;
    }

    function setExpanded(expanded) {
        compact.setAttribute('aria-expanded', String(expanded));
        compactAction.textContent = expanded ? 'Sbalit' : 'Detail';
        if (!expanded) controls.scrollTop = 0;
        updateConnectButton();
    }

    function connectedOnMobile() {
        return smallScreen?.matches && compact && !compact.hidden && !panel.hidden;
    }

    function updateConnectButton() {
        const details = connectedOnMobile();
        button.setAttribute('aria-controls', details ? 'h5-controls' : 'h5-panel');
        button.setAttribute('aria-expanded', details ? compact.getAttribute('aria-expanded') : String(!panel.hidden));
        const label = details ? 'Podrobnosti připojené antény H5' : 'Načíst připojený vysílač z H5';
        button.setAttribute('aria-label', label);
        button.title = label;
    }

    function updateSummary(snapshot, siteName) {
        if (!compact) return;
        const connected = snapshot?.state === 'connected';
        const wasConnected = !compact.hidden;
        if (connected !== wasConnected) {
            compact.hidden = !connected;
            panel.dataset.h5Connected = String(connected);
            closeButton.textContent = connected ? 'Ukončit čtení' : 'Zavřít';
            closeButton.setAttribute('aria-label', connected ? 'Ukončit čtení antény H5' : 'Zavřít panel antény H5');
            setExpanded(false);
        }
        if (!connected) return;
        const mode = /^(?:SA|NSA)$/.test(snapshot.mode) ? '5G ' + snapshot.mode : snapshot.mode;
        const caption = ['H5 připojena', mode, current?.passwordSaveStatus].filter(Boolean).join(' · ');
        if (compactMode.textContent !== caption) compactMode.textContent = caption;
        if (compactSite.textContent !== siteName) compactSite.textContent = siteName;
    }

    async function localBandLock(radio, payload) {
        const route = '/api/h5/band-lock' + (payload ? '' : '?radio=' + encodeURIComponent(radio));
        const response = await fetch(route, {
            method: payload ? 'POST' : 'GET',
            ...(payload && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }),
            cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(45000)
        });
        const data = await response.json().catch(() => null);
        if (!response.ok) {
            const code = data?.code || (response.status === 404 ? 'lock_old_reader' : 'network');
            throw Object.assign(new Error('Band Lock'), { code });
        }
        return data;
    }
    async function readLocalStatus() {
        const response = await fetch('/api/h5/status', {
            cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(20000)
        });
        if (!response.ok) throw new Error('H5');
        return response.json();
    }
    const lockEditor = setupH5LockPanel({
        read(session, radio) {
            return local ? localBandLock(radio) : session.client.readBandLock(radio);
        },
        apply(session, snapshot, wanted, beforeWrite) {
            beforeWrite?.();
            return local ? localBandLock(snapshot.radio, { radio: snapshot.radio, nonce: snapshot.nonce,
                revision: snapshot.revision, ...wanted }) : session.client.applyBandLock(snapshot, wanted, beforeWrite);
        },
        async readStatus(session, observed) {
            if (current !== session) throw new Error('Expired H5 session');
            const snapshot = local ? await readLocalStatus() : await session.client.status();
            if (current !== session) throw new Error('Expired H5 session');
            const links = await present(session, snapshot);
            if (current !== session) throw new Error('Expired H5 session');
            if (snapshot?.state !== 'connected' || h5ServingContext(snapshot) !== observed) {
                display(status.textContent + ' · Připojení se změnilo. Výběr pásem potvrďte znovu u aktuální BTS.',
                    links ?? [], { repeat: true });
            }
            return snapshot;
        }
    });

    function updateCarriers(snapshot) {
        if (snapshot?.state !== 'connected') updateSummary(null);
        if (updated) {
            updated.hidden = snapshot?.state !== 'connected';
            const readAt = updated.hidden ? null : new Date();
            updated.dateTime = readAt?.toISOString() ?? '';
            updated.textContent = readAt ? 'Odečet ' + readAt.toLocaleTimeString('cs-CZ') : '';
        }
        const labels = snapshot?.state === 'connected'
            ? h5VisibleCarriers(snapshot).map(carrier => h5CarrierLabel(carrier, snapshot)).filter(Boolean) : [];
        const key = labels.join('\n');
        if (key === lastCarrierList) return;
        lastCarrierList = key;
        carriers.hidden = !labels.length;
        if (!labels.length) carriers.open = false;
        carriers.querySelector('summary').textContent = `Frekvence hlášené H5 (${labels.length})`;
        carriers.querySelector('ul').replaceChildren(...labels.map(label => {
            const item = document.createElement('li');
            item.textContent = label;
            return item;
        }));
    }

    function resetCellChanges(session) {
        if (session) {
            session.cellHistory = new Map();
            session.cellChanges = new Map();
            session.cellNetwork = '';
        }
        hideCellChanges();
    }

    function hideCellChanges() {
        if (cellChange) {
            cellChange.hidden = true;
            cellChange.textContent = '';
        }
    }

    function updateCellChanges(session, snapshot, cells, matches) {
        const changed = new Set();
        const networkFor = cell => {
            const plmn = String(snapshot[cell.radio]?.plmn ?? '');
            return operatorKey(plmn) ?? cell.operator ?? (/^\d{5,6}$/.test(plmn) ? plmn : '');
        };
        const network = [...new Set(cells.map(networkFor).filter(Boolean))].sort().join(',');
        if (network && session.cellNetwork && network !== session.cellNetwork) resetCellChanges(session);
        if (network) session.cellNetwork = network;
        session.cellHistory ??= new Map();
        session.cellChanges ??= new Map();
        for (const radio of ['lte', 'nr']) {
            if (!h5RadioAllowed(snapshot.mode, radio)) {
                session.cellHistory.delete(radio);
                session.cellChanges.delete(radio);
            }
        }
        for (const cell of cells) {
            const network = networkFor(cell);
            const previous = session.cellHistory.get(cell.radio);
            const same = previous?.id === cell.id && (!previous.network || !network || previous.network === network);
            const next = same ? previous : { id: cell.id, network, site: null };
            if (network) next.network = network;
            const match = matches?.find(match => match.radio === cell.radio && match.id === cell.id && match.operator === cell.operator);
            if (match) next.site = match.sites.length === 1 ? match.sites[0] : null;
            if (previous && !same) {
                session.cellChanges.set(cell.radio, { previous, next, at: new Date() });
                changed.add(cell.radio);
            }
            session.cellHistory.set(cell.radio, next);
        }
        if (!cellChange) return changed;
        const describe = (cell, kind) => {
            if (cell.site) return `${cell.site.name || cell.site.id} (${kind} ${cell.id})`;
            const network = { o2: 'O2', tmobile: 'T-Mobile' }[cell.network] ?? (cell.network ? 'PLMN ' + cell.network : '');
            return `${kind} ${cell.id}` + (network ? ` (${network})` : '');
        };
        const changes = [['lte', 'LTE', 'ECI'], ['nr', '5G', 'NCI']].flatMap(([radio, label, kind]) => {
            const change = session.cellChanges.get(radio);
            if (!change) return [];
            return `${label} ${change.at.toLocaleTimeString('cs-CZ')}: ${describe(change.previous, kind)} → ${describe(change.next, kind)}`;
        });
        const message = changes.length ? 'Změna buňky · ' + changes.join(' · ') : '';
        if (cellChange.textContent !== message) cellChange.textContent = message;
        cellChange.hidden = !message;
        return changed;
    }

    function focusLogin() {
        const { username, password } = form.elements;
        if (form.dataset.savedAccount === 'true') {
            (unlockDevice?.hidden === false ? unlockDevice : useSaved).focus({ preventScroll: true });
            return;
        }
        (username.value.trim() ? password : username).focus({ preventScroll: true });
    }

    function display(message, links = [], { signIn = false, fallback = false, repeat = false } = {}) {
        const view = JSON.stringify([message, links.map(link => [link.operator, link.radio, link.site.id]), signIn, fallback, repeat]);
        if (lastView === view) return;
        lastView = view;
        if (status.textContent !== message) status.textContent = message;
        refresh.hidden = !(repeat && !local);
        refresh.textContent = current?.paused ? 'Pokračovat ve čtení' : 'Načíst znovu';
        setup.hidden = !(signIn && admin);
        more.hidden = !(fallback && !local);
        if (more.hidden) more.open = false;
        addressForm.hidden = more.hidden;
        const wasSigningIn = !form.hidden;
        const hadFormFocus = form.contains(document.activeElement);
        form.hidden = !(signIn && !local);
        if (!form.hidden && !wasSigningIn && (document.activeElement === panel || document.activeElement === button)) {
            focusLogin();
        } else if (form.hidden && hadFormFocus) {
            (connectedOnMobile() ? compact : panel).focus({ preventScroll: true });
        }
        const linkView = JSON.stringify(links.map(link => [link.operator, link.radio, link.site.id, link.label, link.site.name]));
        if (actions.dataset.h5Links === linkView) return;
        actions.dataset.h5Links = linkView;
        actions.replaceChildren();
        for (const { operator, label, site } of links) {
            const select = document.createElement('button');
            select.type = 'button';
            select.textContent = `${label} · ${site.name}`;
            select.title = 'Zobrazit připojený vysílač a parametry H5';
            select.addEventListener('click', () => {
                if (connectedOnMobile()) setExpanded(false);
                showSite(operator, site, true);
            });
            actions.append(select);
        }
    }

    async function present(session, snapshot) {
        updateCarriers(snapshot);
        if (snapshot.state !== 'connected') {
            const waiting = ['disconnected', 'connecting'].includes(snapshot.state);
            if (waiting) hideCellChanges();
            else resetCellChanges(session);
            lockEditor.connect(['disconnected', 'connecting'].includes(snapshot.state) && (admin || !local) ? session : null, [], snapshot);
            onServingChange(null, []);
            const signIn = ['needs_credentials', 'auth_failed'].includes(snapshot.state);
            let message = messages[snapshot.state] || messages.error;
            if (signIn && local && !admin) message += ' Přihlášení nastavte na počítači s místní čtečkou.';
            display(message, [], { signIn, repeat: !signIn });
            if (!waiting) session.focused = '';
            session.target = null;
            return;
        }
        const parts = ['Připojeno'];
        if (snapshot.mode) parts.push(/^(?:SA|NSA)$/.test(snapshot.mode) ? '5G ' + snapshot.mode : snapshot.mode);
        const bands = h5BandSummary(snapshot);
        if (bands) parts.push('Pásma: ' + bands);
        const signal = h5SignalSummary(snapshot);
        if (signal) parts.push(signal);
        const cells = servingCells(snapshot);
        const changedRadios = updateCellChanges(session, snapshot, cells);
        const key = JSON.stringify(cells);
        if (key !== session.resolved) {
            updateSummary(snapshot, cells.length ? 'Hledám vysílač v mapě…' : 'Čekám na ID buňky');
            lockEditor.connect(admin || !local ? session : null, [], snapshot);
            if (session.resolved) onServingChange(null, []);
            if (cells.some(cell => cell.operator)) display(parts.join(' · '), [], { repeat: true });
            let matches;
            try {
                matches = await Promise.all(cells.map(async cell => {
                    const sites = cell.operator ? exactServingSites(await getSites(cell.operator), cell) : [];
                    return { ...cell, sites };
                }));
            } catch {
                if (current !== session || session.paused) return;
                session.target = null;
                session.focused = '';
                onServingChange(snapshot, []);
                updateSummary(snapshot, 'Katalog BTS se nepodařilo načíst');
                display([...parts, 'Katalog BTS se nepodařilo načíst.'].join(' · '), [], { repeat: true });
                return;
            }
            if (current !== session || session.paused) return;
            session.matches = matches;
            session.resolved = key;
        }
        updateCellChanges(session, snapshot, cells, session.matches);
        const links = session.matches.filter(match => match.sites.length === 1)
            .map(match => ({ ...match, site: match.sites[0] }));
        lockEditor.connect(admin || !local ? session : null, links, snapshot);
        onServingChange(snapshot, links);
        if (!cells.length) parts.push('H5 zatím nehlásí úplné ID buňky');
        for (const match of session.matches) {
            if (!match.operator) parts.push(`${match.label} · operátor mimo mapu`);
            else if (!match.sites.length) parts.push(`${match.label} ${match.id} v mapě chybí`);
            else if (match.sites.length > 1) parts.push(`${match.label} ${match.id} odpovídá více vysílačům`);
        }
        if (h5RadioAllowed(snapshot.mode, 'nr') && !cells.some(cell => cell.radio === 'nr') && /^\d+$/.test(snapshot.nr?.pci ?? '')) {
            parts.push(`5G PCI ${snapshot.nr.pci} bez NCI`);
        }
        display(parts.join(' · '), links, { repeat: true });
        const changedSites = links.filter(link => {
            if (!changedRadios.has(link.radio)) return false;
            const previous = session.cellChanges.get(link.radio)?.previous;
            return !previous?.site || previous.site.id !== link.site.id || previous.network !== link.operator;
        });
        const retained = links.find(link => link.operator === session.target?.operator && link.site.id === session.target?.site.id);
        const focused = links.find(link => `${link.operator}:${link.site.id}` === session.focused);
        session.target = changedSites[0] ?? retained ?? focused ?? links[0];
        const cell = cells[0];
        const cellLabel = cell ? (cell.radio === 'nr' ? 'NCI ' : 'ECI ') + cell.id : 'Čekám na ID buňky';
        updateSummary(snapshot, session.target?.site.name || cellLabel);
        await focusFirst(session);
        return links;
    }

    async function focusFirst(session) {
        const target = session?.target;
        if (!target) {
            return;
        }
        const key = `${target.operator}:${target.site.id}`;
        if (key !== session.focused && await showSite(target.operator, target.site, false)) session.focused = key;
    }

    async function directSignIn(session, intent) {
        const enabled = passwordControls(session);
        const account = passwords.remembered(session.address);
        const hasDeviceLogin = unlockDevice?.hidden === false;
        if (!session.formPrepared) {
            if (account) form.elements.username.value = account;
            if (rememberDevice) rememberDevice.checked = hasDeviceLogin;
            session.formPrepared = true;
        }
        // If a LAN permission prompt consumed the tap, wait for the explicit unlock button.
        const fromDevice = hasDeviceLogin && (intent === 'device' ||
            (intent === 'remembered' && !session.manual && navigator.userActivation?.isActive));
        const fromStore = enabled && (intent === 'saved' ||
            (intent === 'remembered' && !hasDeviceLogin && !passwords.needsPassword(session.address)));
        if (intent !== 'typed' && !fromStore && !fromDevice) {
            display(`Přihlaste se k H5 na ${session.address}.`, [], { signIn: true });
            if (!passwords.supported && !hasDeviceLogin) passwordNotice('Prohlížeč může heslo doplnit přímo do formuláře.');
            return false;
        }
        let username = fromStore && account && !session.manual ? account : form.elements.username.value.trim();
        let password;
        passwordNotice();
        if (fromStore || fromDevice) {
            session.passwordSheet = true;
            display(fromDevice ? 'Odemkněte přihlášení H5…' : 'Vyberte účet ve správci hesel…');
            try {
                let entry;
                try {
                    entry = fromDevice ? await deviceLogin.get(session.address, session.end.signal) :
                        await passwords.get(username, session.end.signal);
                } catch (error) {
                    if (current !== session) return false;
                    passwordNotice(error.code === 'cancelled' ? 'Odemknutí bylo zrušeno. Zkuste ho znovu.' :
                        'Uložené přihlášení se nepodařilo odemknout. Zkuste to znovu nebo použijte heslo.');
                }
                if (current !== session) return false;
                if (!entry) {
                    session.manual = true;
                    passwordControls(session);
                    display(`Přihlaste se k H5 na ${session.address}.`, [], { signIn: true });
                    if (!fromDevice) passwordNotice('Vyberte heslo z nabídky u pole nebo ho zadejte ručně.');
                    return false;
                }
                username = entry.username;
                password = entry.password;
                if (document.hidden && !await waitForForeground(session)) return false;
            } finally {
                session.passwordSheet = false;
            }
        } else {
            password = form.elements.password.value;
        }
        // Chrome also uses the disappearance of submitted fields as a success
        // signal. Keep them intact until the antenna acknowledges the login.
        display('Přihlašuji k anténě H5…', [], { signIn: intent === 'typed' });
        try {
            await session.client.login(username, password);
        } catch (error) {
            if (current === session) form.elements.password.value = '';
            if (current === session && (fromStore || fromDevice) && error.code === 'auth_failed') {
                session.manual = true;
                if (fromStore) passwords.rejectSaved(session.address);
                passwordControls(session);
                passwordNotice('H5 uložené heslo odmítla. Zadejte aktuální heslo k anténě.');
            }
            throw error;
        }
        if (current !== session) return false;
        session.signedIn = true;
        if (document.hidden && !await waitForForeground(session)) return false;
        if (intent === 'typed' && rememberDeviceOption?.hidden === false && rememberDevice?.checked) {
            session.passwordSheet = true;
            try {
                await deviceLogin.save(session.address, username, password, session.end.signal);
                if (current !== session) return false;
                session.passwordSaveStatus = 'Heslo uloženo';
                passwordNotice('Přihlášení je uložené na tomto zařízení.');
            } catch (error) {
                if (current !== session) return false;
                session.passwordSaveStatus = 'Heslo neuloženo';
                passwordNotice(error.code === 'unsupported' ?
                    'Správce přístupových klíčů v tomto zařízení nepodporuje šifrované uložení hesla H5.' :
                    'Připojení funguje. Přihlášení se na tomto zařízení nepodařilo uložit.');
            } finally {
                session.passwordSheet = false;
            }
        } else if (enabled && !fromDevice) {
            session.passwordSheet = true;
            try {
                if (fromStore) passwords.remember(session.address, username);
                const accepted = fromStore || await passwords.save(session.address, username, password, () => current === session);
                if (current !== session) return false;
                session.passwordSaveStatus = accepted ? '' : 'Heslo neuloženo';
                // Chromium acknowledges store() before the user answers its save prompt.
                passwordNotice(accepted ? '' : 'Přihlášení proběhlo. Správce hesel uložení nepřijal.');
            } finally {
                session.passwordSheet = false;
            }
        } else if (fromDevice) {
            session.passwordSaveStatus = '';
        }
        form.elements.password.value = '';
        if (document.hidden && !await waitForForeground(session)) return false;
        if (session.paused) return false;
        display('Načítám buňku H5…');
        passwordControls(session);
        return true;
    }

    async function update(session, intent = '') {
        if (current !== session || session.busy) return;
        session.busy = true;
        clearTimeout(timer);
        let poll = local;
        try {
            let snapshot;
            if (local) {
                snapshot = await readLocalStatus();
            } else {
                if (!session.client) {
                    const { createDirectH5 } = await import('./h5-direct.mjs?v=13');
                    if (current !== session) return;
                    session.client = createDirectH5({ address: session.address });
                }
                if (!session.verified) {
                    await session.client.probe();
                    session.verified = true;
                    if (current !== session) return;
                }
                if (!session.signedIn && !await directSignIn(session, intent)) return;
                if (current !== session || session.paused) return;
                snapshot = await session.client.status();
                poll = true;
            }
            if (current === session && !session.paused) await present(session, snapshot);
        } catch (error) {
            if (current !== session || session.paused) return;
            lockEditor.connect(null, [], null);
            updateCarriers(null);
            resetCellChanges(session);
            onServingChange(null, []);
            session.target = null;
            session.focused = '';
            if (!local && ['auth_failed', 'needs_credentials'].includes(error.code)) {
                session.client?.clear();
                const expired = session.signedIn && error.code === 'needs_credentials';
                session.signedIn = false;
                if (expired) session.manual = false;
                passwordControls(session);
                display(expired ? 'Přihlášení k H5 vypršelo.' : messages[error.code], [], { signIn: true });
                poll = false;
            } else if (!local && ['network', 'device'].includes(error.code)) {
                session.client?.clear();
                session.verified = false;
                session.signedIn = false;
                session.formPrepared = false;
                passwordControls(null);
                passwordNotice();
                const detail = error.code === 'device'
                    ? `Na ${session.address} odpovědělo zařízení, které mapa nerozpoznala jako GreenPacket H5 (stejnou adresu může používat Wi-Fi router).`
                    : `Ověřte, že na ${session.address} otevřete správu GreenPacket H5 a že má mapa v prohlížeči přístup k místní síti.`;
                display(wifiHint + ' ' + detail, [], { fallback: true, repeat: true });
                poll = false;
            } else {
                display(local ? 'Údaje H5 nebo data mapy se nepodařilo načíst. Zkusím to znovu.' :
                    'Údaje H5 nebo data mapy se nepodařilo načíst.', [], { repeat: true });
            }
        } finally {
            session.busy = false;
            if (current === session) {
                submit.disabled = false;
                refresh.disabled = false;
                session.poll = poll;
                if (session.resumeRequested && !document.hidden) {
                    session.resumeRequested = false;
                    refreshPanel();
                } else if (poll && !session.paused && !document.hidden) {
                    timer = setTimeout(() => update(session), local ? 10000 : 5000);
                }
            }
        }
    }

    function clearSession() {
        clearTimeout(timer);
        const ended = current;
        current = null;
        ended?.end.abort();
        lockEditor.connect(null, [], null);
        updateCarriers(null);
        resetCellChanges(ended);
        onServingChange(null, []);
        ended?.client?.clear();
        passwordControls(null);
        passwordNotice();
        form.elements.username.value = form.elements.username.defaultValue;
        form.elements.password.value = '';
    }
    function sessionFor(address) {
        return { address, end: new AbortController(), poll: local, resolved: '', focused: '', matches: [] };
    }

    function waitForForeground(session) {
        return new Promise(resolve => {
            function ready() {
                if (document.hidden && !session.end.signal.aborted) return;
                document.removeEventListener('visibilitychange', ready);
                session.end.signal.removeEventListener('abort', ready);
                resolve(current === session);
            }
            document.addEventListener('visibilitychange', ready);
            session.end.signal.addEventListener('abort', ready);
            ready();
        });
    }
    function close() {
        clearSession();
        panel.hidden = true;
        button.setAttribute('aria-expanded', 'false');
        button.focus({ preventScroll: true });
    }
    function start(address = '192.168.0.1', focus = true) {
        current = sessionFor(address);
        resetCellChanges(current);
        current.autoProbe = !local && !focus;
        submit.disabled = false;
        refresh.disabled = false;
        panel.hidden = false;
        button.setAttribute('aria-expanded', 'true');
        if (focus) panel.focus({ preventScroll: true });
        display(messages.discovering);
        update(current, focus ? 'remembered' : '');
    }
    function refreshPanel(fromH5 = false) {
        if (!current) return start(undefined, fromH5);
        if (current.paused) {
            if (current.busy) {
                current.resumeRequested = true;
                return;
            }
            current.paused = false;
            current.verified = false;
        }
        // Some browsers require a user gesture for the first LAN request.
        if (current.autoProbe && current.busy && !current.verified) {
            const address = current.address;
            clearSession();
            return start(address, fromH5);
        }
        current.autoProbe = false;
        if (!form.hidden && !current.busy) {
            if (fromH5 && form.dataset.savedAccount === 'true') {
                update(current, 'remembered');
                return;
            }
            focusLogin();
            return;
        }
        panel.focus({ preventScroll: true });
        if (current.busy) return;
        refresh.disabled = true;
        display(local || current.signedIn ? 'Načítám buňku H5…' : messages.discovering);
        update(current, fromH5 ? 'remembered' : '');
    }
    function interrupted(message, offline = false) {
        if (!current || (!current.busy && !current.signedIn && (!offline || !more.hidden))) return;
        const address = current.address;
        clearSession();
        current = sessionFor(address);
        refresh.disabled = false;
        display(message, [], { fallback: true, repeat: true });
    }
    compact?.addEventListener('click', () => setExpanded(compact.getAttribute('aria-expanded') !== 'true'));
    smallScreen?.addEventListener('change', updateConnectButton);
    button.addEventListener('click', () => {
        if (connectedOnMobile()) {
            setExpanded(compact.getAttribute('aria-expanded') !== 'true');
            compact.focus({ preventScroll: true });
        } else refreshPanel(true);
    });
    refresh.addEventListener('click', () => refreshPanel());
    closeButton.addEventListener('click', close);
    document.addEventListener('click', event => {
        if (!connectedOnMobile() || compact.getAttribute('aria-expanded') !== 'true') return;
        if (panel.contains(event.target) || button.contains(event.target)) return;
        if (!document.getElementById('h5-lock-home').hidden) return;
        setExpanded(false);
    });
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || !current || event.defaultPrevented) return;
        if (connectedOnMobile()) {
            if (compact.getAttribute('aria-expanded') === 'true' && (panel.contains(event.target) || event.target === button)) {
                event.preventDefault();
                setExpanded(false);
                compact.focus({ preventScroll: true });
            }
            return;
        }
        if (!panel.contains(event.target) && event.target.closest?.('input, textarea, [open]')) return;
        event.preventDefault();
        close();
    });
    addressForm.addEventListener('submit', async event => {
        event.preventDefault();
        const input = addressForm.elements.address;
        const address = input.value.trim();
        const session = current;
        const { isPrivateH5Address } = await import('./h5-direct.mjs?v=13');
        if (current !== session) return;
        if (!isPrivateH5Address(address)) {
            input.setCustomValidity('Zadejte soukromou IPv4 adresu antény, například 192.168.0.1.');
            input.reportValidity();
            return;
        }
        clearSession();
        start(address);
    });
    addressForm.elements.address.addEventListener('input', () => addressForm.elements.address.setCustomValidity(''));
    form.addEventListener('submit', event => {
        event.preventDefault();
        if (!current || current.busy || form.hidden || manualFields?.hidden) return;
        submit.disabled = true;
        display('Přihlašuji k anténě H5…', [], { signIn: true });
        update(current, 'typed');
    });
    unlockDevice?.addEventListener('click', () => {
        if (current?.verified && !current.busy && !form.hidden) update(current, 'device');
    });
    forgetDevice?.addEventListener('click', () => {
        if (!current?.verified || current.busy) return;
        if (!deviceLogin.forget(current.address)) {
            passwordNotice('Přihlášení se nepodařilo smazat.');
            return;
        }
        rememberDevice.checked = false;
        current.passwordSaveStatus = '';
        current.manual = true;
        passwordControls(current);
        passwordNotice('Šifrované přihlášení H5 bylo smazáno.');
    });
    useSaved?.addEventListener('click', () => {
        if (current?.verified && !current.busy && !form.hidden) update(current, 'saved');
    });
    useManual?.addEventListener('click', () => {
        if (!current?.verified || current.busy) return;
        current.manual = true;
        passwordControls(current);
        focusLogin();
    });
    forget?.addEventListener('click', () => {
        if (!current?.verified || (current.busy && !current.signedIn) || current.passwordSheet) return;
        const enable = !passwords.enabled(current.address);
        if (!passwords.setEnabled(current.address, enable)) {
            passwordNotice('Prohlížeč nemohl uložit tuto volbu.');
            return;
        }
        current.manual = !enable;
        current.passwordSaveStatus = '';
        passwordControls(current);
        passwordNotice(enable ? 'Správce hesel je zapnutý.' : 'Pro tuto adresu je nastavené ruční přihlášení.');
    });
    document.addEventListener('visibilitychange', () => {
        clearTimeout(timer);
        if (document.hidden && !local && current?.signedIn && !current.passwordSheet) {
            // Keep the in-memory login. The next tap checks the current LAN
            // before the token is used again, including after a screen lock.
            current.paused = true;
            current.resumeRequested = false;
            lockEditor.connect(null, [], null);
            updateCarriers(null);
            onServingChange(null, []);
            display('Čtení H5 je pozastavené.', [], { repeat: true });
        }
        if (!document.hidden && current?.poll && !current.paused) update(current);
    });
    if (!local) {
        window.addEventListener('offline', () => interrupted(wifiHint + ' Zařízení je teď offline.', true));
        const connection = navigator.connection;
        const estimates = () => [connection.rtt, connection.downlink, connection.effectiveType, connection.saveData].join('|');
        if (connection) {
            let type = connection.type;
            let quality = estimates();
            connection.addEventListener?.('change', () => {
                const nextQuality = estimates();
                const estimatesOnly = type === connection.type && quality !== nextQuality;
                type = connection.type;
                quality = nextQuality;
                if (!estimatesOnly && current?.verified) interrupted('Připojení se změnilo. ' + wifiHint);
            });
        }
        window.addEventListener('pagehide', () => interrupted('Pro nový odečet stiskněte H5.', true));
    }
    document.dispatchEvent(new Event('bts-h5-ready'));
    const early = button.dataset.earlyH5;
    delete button.dataset.earlyH5;
    if (early === 'open' || (!early && new URLSearchParams(location.search).get('h5') === '1')) {
        start(undefined, early === 'open');
    }
    return {
        mapReady: ({ recenter = false } = {}) => {
            if (recenter && current) current.focused = '';
            return focusFirst(current);
        },
        mountBandLock: lockEditor.mount
    };
}
