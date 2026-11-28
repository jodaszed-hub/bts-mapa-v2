// These are conventional band names in MHz. The serving-cell view shows a
// carrier's measured or channel-derived frequency separately.
const nominalMHz = { 1: 2100, 2: 1900, 3: 1800, 5: 850, 7: 2600, 8: 900, 20: 800,
    28: 700, 32: 1500, 38: 2600, 40: 2300, 41: 2500, 42: 3500, 43: 3700,
    77: '3300–4200', 78: '3300–3800', 79: '4400–5000' };

const messages = {
    lock_old_reader: 'Na počítači běží starší verze místní čtečky. Spusťte aktualizovanou čtečku a v mapě, kterou otevře, klikněte na H5. Původní mapu můžete nechat otevřenou.',
    lock_unavailable: 'Anténa tomuto účtu výběr pásem nezpřístupnila nebo jej její firmware nepodporuje.',
    lock_conflict: 'Nastavení nebo připojená anténa se mezitím změnily. Načtěte aktuální stav.',
    lock_protected: 'H5 tuto operaci nepovolila. V místní správě H5 zkontrolujte oprávnění účtu a vlastní pravidla pro pásma.',
    lock_invalid: 'Anténa tento výběr pásem nepřijala. Načtěte znovu dostupná pásma.',
    lock_unverified: 'Výsledek změny se nepodařilo ověřit. Po obnovení spojení načtěte stav znovu.',
    lock_busy: 'Probíhá jiná operace s pásmy. Za chvíli načtěte stav znovu.',
    lock_target_changed: 'Připojená BTS se mezitím změnila nebo již není dostupná. Načtěte nový odečet a výběr pásem potvrďte znovu u aktuální BTS.',
    lock_target_unverified: 'Aktuální připojení k této BTS se nepodařilo ověřit. Nic se neuložilo. Načtěte nový odečet a výběr pásem potvrďte znovu.',
    needs_credentials: 'Pro čtení nastavení se znovu přihlaste k H5.',
    network: 'Spojení s anténou se nepodařilo navázat. Zkontrolujte místní síť a zkuste nový odečet.'
};

function bandName(radio, value) { return (radio === 'lte' ? 'B' : 'n') + value; }
function radioName(radio) { return radio === 'lte' ? '4G LTE' : '5G NR'; }
function describe(radio, mode, bands) {
    if (mode === 'auto') return 'Automaticky · všechna pásma dle firmwaru';
    return bands.map(band => bandName(radio, band)).join(', ') || 'vlastní pravidla antény';
}

export function h5ServingContext(snapshot) {
    return JSON.stringify([snapshot?.state, snapshot?.mode, snapshot?.operator,
        snapshot?.lte?.eci, snapshot?.lte?.plmn, snapshot?.nr?.nci, snapshot?.nr?.plmn]);
}

export function setupH5LockPanel({ read, apply, readStatus }) {
    const el = id => document.getElementById('h5-lock-' + id);
    const openButton = el('open');
    const home = el('home');
    const editor = el('editor');
    const tech = el('radio');
    const fields = el('selection');
    const options = el('options');
    const auto = el('auto');
    const manual = el('manual');
    const saved = el('saved');
    const status = el('status');
    const save = el('apply');
    const cancel = el('cancel');
    const reload = el('read');
    let session = null;
    let sites = [];
    let target = null;
    let generation = 0;
    let settings = null;
    let checks = [];
    let confirming = false;
    let phase = '';
    let preferred = 'lte';
    let servingContext = '';

    function clearDraft() {
        settings = null;
        checks = [];
        confirming = false;
        fields.hidden = saved.hidden = save.hidden = cancel.hidden = true;
        options.replaceChildren();
        status.textContent = '';
    }

    function close() {
        ++generation;
        clearDraft();
        phase = '';
        target = null;
        editor.hidden = home.hidden = true;
        openButton.setAttribute('aria-expanded', 'false');
        if (editor.parentNode !== home) home.append(editor);
    }

    function draft() {
        return auto.checked ? { mode: 'auto', bands: [] } : {
            mode: 'manual', bands: checks.filter(row => row.input.checked).map(row => row.band)
        };
    }

    function updateButtons() {
        tech.disabled = phase === 'write';
        reload.disabled = Boolean(phase);
        fields.disabled = Boolean(phase) || !settings?.editable || confirming;
        save.hidden = !settings?.editable;
        if (!settings) return;
        const wanted = draft();
        const identical = wanted.mode === settings.mode && wanted.bands.length === settings.selected.length
            && wanted.bands.every(band => settings.selected.includes(band));
        save.disabled = Boolean(phase) || !settings.editable || identical ||
            (wanted.mode === 'manual' && !wanted.bands.length);
        save.textContent = confirming ? 'Potvrdit a uložit' : 'Použít změnu';
        cancel.hidden = !confirming || phase === 'write';
    }

    function showSnapshot(next, verified) {
        if (next?.radio !== tech.value || !['manual', 'auto'].includes(next.mode) ||
            !Array.isArray(next.selected) || !Array.isArray(next.available) ||
            typeof next.editable !== 'boolean' || typeof next.revision !== 'string' || !next.revision) {
            throw Object.assign(new Error('Band Lock'), { code: verified ? 'lock_unverified' : 'lock_unavailable' });
        }
        settings = next;
        confirming = false;
        fields.hidden = saved.hidden = false;
        auto.checked = next.mode === 'auto';
        manual.checked = !auto.checked;
        saved.textContent = 'Nastavení v H5 · ' + describe(next.radio, next.mode, next.selected);
        const nodes = [];
        checks = next.available.map(band => {
            const label = document.createElement('label');
            const input = document.createElement('input');
            input.type = 'checkbox';
            input.value = String(band);
            input.checked = next.mode === 'auto' || next.selected.includes(band);
            label.append(input, document.createTextNode(bandName(next.radio, band)));
            if (Object.hasOwn(nominalMHz, band)) {
                const mhz = document.createElement('small');
                mhz.textContent = nominalMHz[band] + ' MHz';
                label.append(mhz);
            }
            nodes.push(label);
            return { input, band };
        });
        options.replaceChildren(...nodes);
        status.textContent = !next.editable ? 'Nastavení této antény lze pouze přečíst. Změny jsou dostupné v místní správě H5.' :
            verified ? 'Uloženo a ověřeno novým odečtem z H5.' : '';
    }

    async function load() {
        if (!session || phase === 'write' || editor.hidden) return;
        const ticket = ++generation;
        clearDraft();
        phase = 'read';
        status.textContent = 'Načítám nastavení ' + radioName(tech.value) + ' z antény…';
        updateButtons();
        try {
            const snapshot = await read(session, tech.value);
            if (generation === ticket) showSnapshot(snapshot, false);
        } catch (error) {
            if (generation === ticket) status.textContent = messages[error.code] || messages.network;
        } finally {
            if (generation === ticket) { phase = ''; updateButtons(); }
        }
    }

    async function submit() {
        if (!session || !settings?.editable || phase || save.disabled || editor.hidden) return;
        const wanted = draft();
        if (!confirming) {
            confirming = true;
            status.textContent = radioName(tech.value) + ' · ' + describe(tech.value, wanted.mode, wanted.bands) +
                '. Mobilní připojení se může krátce přerušit.';
            updateButtons();
            return;
        }
        const ticket = ++generation;
        const owner = session;
        const station = target;
        const observed = servingContext;
        const baseline = settings;
        const stillCurrent = () => generation === ticket && session === owner && target === station &&
            !editor.hidden && servingContext === observed && (!station || matched(station.operator, station.id));
        const beforeWrite = () => {
            if (!stillCurrent()) throw Object.assign(new Error('Band Lock'), { code: 'lock_target_changed' });
        };
        phase = 'write';
        status.textContent = station ? 'Ověřuji aktuálně připojenou BTS před změnou pásem…' :
            'Ukládám změnu a ověřuji nastavení v anténě…';
        updateButtons();
        try {
            if (station) {
                let fresh;
                try {
                    if (typeof readStatus !== 'function') throw new Error('Missing status reader');
                    fresh = await readStatus(owner, observed);
                } catch {
                    throw Object.assign(new Error('Band Lock'), { code: 'lock_target_unverified' });
                }
                if (!stillCurrent()) return;
                if (fresh?.state !== 'connected' || h5ServingContext(fresh) !== observed) {
                    throw Object.assign(new Error('Band Lock'), { code: 'lock_target_changed' });
                }
                beforeWrite();
                status.textContent = 'Ukládám změnu a ověřuji nastavení v anténě…';
            }
            const next = await apply(owner, baseline, wanted, station ? beforeWrite : undefined);
            if (generation !== ticket) return;
            if (next?.mode !== wanted.mode || !Array.isArray(next.selected) || next.selected.length !== wanted.bands.length ||
                !wanted.bands.every(band => next.selected.includes(band))) {
                throw Object.assign(new Error('Band Lock'), { code: 'lock_unverified' });
            }
            showSnapshot(next, true);
        } catch (error) {
            if (generation === ticket) {
                clearDraft();
                status.textContent = error.code === 'network' ? messages.lock_unverified :
                    messages[error.code] || messages.lock_unverified;
            }
        } finally {
            if (generation === ticket) { phase = ''; updateButtons(); }
        }
    }

    function edit() {
        confirming = false;
        status.textContent = !auto.checked && !checks.some(row => row.input.checked)
            ? 'Zaškrtněte alespoň jedno pásmo nebo zvolte automatický výběr.' : '';
        updateButtons();
    }
    auto.addEventListener('change', () => {
        if (auto.checked) for (const { input } of checks) input.checked = true;
        edit();
    });
    manual.addEventListener('change', edit);
    options.addEventListener('change', () => { manual.checked = true; edit(); });
    el('all').addEventListener('click', () => {
        manual.checked = true;
        for (const { input } of checks) input.checked = true;
        edit();
    });
    cancel.addEventListener('click', edit);
    save.addEventListener('click', submit);
    tech.addEventListener('change', load);
    reload.addEventListener('click', load);

    function open(host, site) {
        close();
        target = site;
        host.append(editor);
        home.hidden = host !== home;
        openButton.setAttribute('aria-expanded', String(host === home));
        editor.hidden = false;
        const siteRadios = site ? sites.filter(link => link.operator === site.operator && link.site.id === site.id)
            .map(link => link.radio) : [];
        tech.value = siteRadios.length === 1 && ['lte', 'nr'].includes(siteRadios[0]) ? siteRadios[0] : preferred;
        load();
        const detail = site && host.closest?.('.bts-detail');
        if (detail && matchMedia('(max-width: 650px), (max-height: 480px)').matches) {
            const offset = editor.getBoundingClientRect().top - detail.getBoundingClientRect().top;
            detail.scrollTop += Math.max(0, offset - 44);
        }
    }
    openButton.addEventListener('click', () => {
        if (!session) return;
        if (!editor.hidden && !target) close();
        else open(home, null);
    });
    const matched = (operator, id) => sites.some(link => link.operator === operator && link.site.id === id);
    return {
        connect(next, links, snapshot) {
            sites = links;
            // A draft belongs to the serving cell observed when it was opened,
            // including drafts in the main H5 panel and same-site cell changes.
            const context = h5ServingContext(snapshot);
            const changed = session && context !== servingContext;
            const remount = next === session && changed && target && matched(target.operator, target.id)
                ? { host: editor.parentNode, site: target } : null;
            if (next !== session || changed || (target && !matched(target.operator, target.id))) close();
            servingContext = context;
            session = next;
            openButton.hidden = !session;
            preferred = /^(?:5G\s*)?SA$/i.test(snapshot?.mode) ? 'nr' : 'lte';
            if (remount) open(remount.host, remount.site);
        },
        mount(host, operator, id) {
            if (!session || !matched(operator, id)) return () => {};
            const site = { operator, id };
            open(host, site);
            return () => { if (target === site) close(); };
        }
    };
}
