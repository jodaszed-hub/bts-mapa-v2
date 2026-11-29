import { desktopReader, usingHotspot, hotspotRpc } from './max6-hotspot.mjs?v=26';
const byId = name => document.getElementById('max6-bands-' + name);
const host = byId('host');
if (host && (desktopReader || usingHotspot())) {
    const toggle = byId('toggle');
    const editor = byId('editor');
    const controls = byId('controls');
    const technology = byId('radio');
    const mode = byId('mode');
    const fieldset = byId('options');
    const summary = byId('summary');
    const status = byId('status');
    const apply = byId('apply');
    const reload = byId('reload');
    const url = '/api/max6/band-lock';
    let snapshot = null;
    let selection = new Set();
    let stale = true;
    let generation = 0;
    let reading = null;
    let saving = false;
    function notifyBusy() {
        window.dispatchEvent(new CustomEvent('max6-settings-busy', { detail: Boolean(reading || saving) }));
    }

    const radioLabel = radio => radio === 'lte' ? '4G' : '5G';
    const bandLabel = (radio, number) => (radio === 'lte' ? 'B' : 'n') + number;
    const wellFormed = list => Array.isArray(list) && list.length <= 256 &&
        list.every(n => Number.isInteger(n) && n > 0 && n <= 1024) && new Set(list).size === list.length;
    const sameBands = (left, right) => left.length === right.size && left.every(n => right.has(n));

    function verified(data) {
        if (!data || typeof data.nonce !== 'string' || !data.nonce) throw new Error('Čtečka nevrátila platný odečet pásem.');
        for (const radio of ['lte', 'nr']) {
            const settings = data[radio];
            if (!settings || !['auto', 'band', 'protected'].includes(settings.mode) ||
                !wellFormed(settings.options) || !wellFormed(settings.bands) ||
                (settings.mode === 'band' && (!settings.bands.length || settings.bands.some(n => !settings.options.includes(n))))) {
                throw new Error('Čtečka nevrátila úplné nastavení pásem.');
            }
        }
        return data;
    }

    function protectedLock() {
        return snapshot && (snapshot.lte.mode === 'protected' || snapshot.nr.mode === 'protected');
    }

    function updateSave() {
        if (!snapshot) return;
        const current = snapshot[technology.value];
        const manual = mode.value === 'band';
        const changed = mode.value !== current.mode || (manual && !sameBands(current.bands, selection));
        const editable = !stale && !protectedLock() && current.options.length > 0;
        apply.hidden = !editable;
        apply.disabled = !editable || saving || !changed || (manual && selection.size === 0);
        technology.disabled = saving || stale;
        mode.disabled = !editable || saving;
        fieldset.disabled = !editable || saving;
    }

    function drawOptions() {
        const radio = technology.value;
        const current = snapshot[radio];
        const manual = mode.value === 'band';
        fieldset.hidden = !manual;
        summary.hidden = manual || !current.options.length;
        summary.textContent = summary.hidden ? '' : current.options.map(n => bandLabel(radio, n)).join(', ');
        const boxes = manual ? current.options.map(n => {
            const label = document.createElement('label');
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.value = String(n);
            box.checked = selection.has(n);
            label.append(box, bandLabel(radio, n));
            return label;
        }) : [];
        fieldset.querySelector('div').replaceChildren(...boxes);
        updateSave();
    }

    function loadSelection(message = '') {
        const current = snapshot[technology.value];
        const special = mode.querySelector('[value="protected"]');
        special.hidden = current.mode !== 'protected';
        mode.value = current.mode;
        // Start a manual draft from the antenna's current choices. In automatic
        // mode all offered bands are eligible, including when the firmware omits its mask.
        selection = new Set(current.mode === 'auto' ? current.options : current.bands);
        controls.hidden = false;
        reload.hidden = false;
        reload.disabled = saving;
        if (protectedLock()) {
            status.textContent = 'Anténa má pokročilé uzamčení frekvence nebo buňky. Nastavení zde lze pouze zobrazit.';
        } else if (!current.options.length) {
            status.textContent = 'Anténa pro tuto síť neuvedla dostupná pásma.';
        } else {
            status.textContent = message;
        }
        drawOptions();
    }

    async function receive(response) {
        const data = await response.json().catch(() => null);
        if (!response.ok) throw new Error(typeof data?.message === 'string' ? data.message : 'Čtečka MAX6 požadavek nedokončila.');
        return verified(data);
    }

    function clearDraft() {
        snapshot = null;
        selection.clear();
        stale = true;
        controls.hidden = true;
        summary.hidden = true;
        fieldset.hidden = true;
        fieldset.querySelector('div').replaceChildren();
        apply.hidden = true;
        reload.hidden = true;
    }

    async function read() {
        if (editor.hidden || saving || reading) return;
        const index = ++generation;
        const controller = new AbortController();
        reading = controller;
        notifyBusy();
        const timeout = setTimeout(() => controller.abort(), 90000);
        clearDraft();
        status.textContent = 'Načítám povolená pásma z MAX6…';
        try {
            const response = usingHotspot() ? await hotspotRpc('bands', {}, controller.signal) : await fetch(url, { mode: 'same-origin', redirect: 'error',
                cache: 'no-store', signal: controller.signal });
            const result = await receive(response);
            if (generation !== index || editor.hidden) return;
            snapshot = result;
            stale = false;
            loadSelection();
        } catch (error) {
            if (generation !== index || editor.hidden) return;
            status.textContent = error.name === 'AbortError' ? 'Čtení trvá příliš dlouho.' :
                error instanceof TypeError ? 'Čtečka MAX6 neodpovídá.' : error.message;
            reload.hidden = false;
            reload.disabled = false;
        } finally {
            clearTimeout(timeout);
            if (reading === controller) { reading = null; notifyBusy(); }
        }
    }

    async function save() {
        if (!snapshot || stale || saving || apply.hidden || apply.disabled) return;
        const radio = technology.value;
        const body = { nonce: snapshot.nonce, radio, mode: mode.value,
            bands: mode.value === 'auto' ? [] : [...selection].sort((a, b) => a - b) };
        const index = ++generation;
        stale = true; // A failed write may already have reached the radio.
        saving = true;
        notifyBusy();
        updateSave();
        reload.disabled = true;
        status.textContent = 'Ukládám změnu a ověřuji nastavení…';
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 180000);
        try {
            const response = usingHotspot() ? await hotspotRpc('apply', body, controller.signal) : await fetch(url, { method: 'POST', mode: 'same-origin', redirect: 'error',
                cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
                signal: controller.signal });
            const result = await receive(response);
            if (generation !== index || editor.hidden) return;
            snapshot = result;
            stale = false;
            const settings = result[radio];
            const same = settings.mode === body.mode && (body.mode === 'auto' || sameBands(settings.bands, new Set(body.bands)));
            loadSelection(same ? 'Výběr ' + radioLabel(radio) + ' byl uložen a ověřen na anténě.' :
                'Anténa vrátila jiný výběr. Zobrazují se nově načtené hodnoty.');
        } catch (error) {
            if (generation !== index || editor.hidden) return;
            const cause = error.name === 'AbortError' ? 'Čas pro ověření vypršel.' :
                error instanceof TypeError ? 'Spojení s čtečkou bylo přerušeno.' : error.message;
            status.textContent = cause + ' Před další změnou načtěte nastavení znovu.';
        } finally {
            clearTimeout(timeout);
            saving = false;
            notifyBusy();
            if (!editor.hidden) {
                reload.hidden = false;
                reload.disabled = false;
                if (snapshot) updateSave();
                else status.textContent = 'Pro aktuální nastavení načtěte pásma znovu.';
            }
        }
    }

    function closeEditor() {
        generation++;
        if (reading) {
            reading.abort();
            reading = null;
            notifyBusy();
        }
        editor.hidden = true;
        toggle.setAttribute('aria-expanded', 'false');
        clearDraft();
        status.textContent = '';
    }

    toggle.addEventListener('click', () => {
        if (!editor.hidden) { closeEditor(); return; }
        editor.hidden = false;
        technology.value = 'lte';
        toggle.setAttribute('aria-expanded', 'true');
        if (saving) {
            status.textContent = 'Čekám na ověření předchozí změny…';
            return;
        }
        read();
    });
    byId('close').addEventListener('click', () => { closeEditor(); toggle.focus(); });
    reload.addEventListener('click', read);
    apply.addEventListener('click', save);
    technology.addEventListener('change', () => { if (snapshot && !stale) loadSelection(); });
    mode.addEventListener('change', () => {
        if (!snapshot || stale || protectedLock()) return;
        status.textContent = '';
        drawOptions();
    });
    fieldset.addEventListener('change', event => {
        const input = event.target;
        if (!snapshot || stale || protectedLock() || !input.matches('input[type=checkbox]')) return;
        const band = Number(input.value);
        if (!snapshot[technology.value].options.includes(band)) return;
        if (input.checked) selection.add(band);
        else selection.delete(band);
        updateSave();
    });
    window.addEventListener('max6-status', event => {
        const available = (desktopReader || usingHotspot()) && ['connected', 'disconnected'].includes(event.detail?.state);
        if (!available && !editor.hidden) closeEditor();
        host.hidden = !available;
    });
}
