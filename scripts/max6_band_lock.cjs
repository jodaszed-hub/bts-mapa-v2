'use strict';

const { ORIGIN, Max6UiError, runLocalBrowser, exitWithError } = require('./max6_browser.cjs');
const { openBandSelection, enterBandPage, currentMode } = require('./max6_admin.cjs');
const { setTimeout: delay } = require('node:timers/promises');

const radios = ['lte', 'nr'];
const fail = code => { throw new Max6UiError(code); };
const objectKeys = (object, expected) => object && typeof object === 'object' && !Array.isArray(object) &&
    Object.keys(object).sort().join(',') === [...expected].sort().join(',');

function orderedBands(bands) {
    if (!Array.isArray(bands) || bands.some(band => !Number.isInteger(band) || band <= 0 || band > 1024) ||
        new Set(bands).size !== bands.length) fail(8);
    return [...bands].sort((a, b) => a - b);
}

function normalizedRadio(row) {
    if (!objectKeys(row, ['mode', 'bands', 'options']) || !['auto', 'band', 'protected'].includes(row.mode)) fail(8);
    const options = orderedBands(row.options);
    const bands = orderedBands(row.bands);
    if ((row.mode === 'band') !== Boolean(bands.length) || bands.some(band => !options.includes(band))) fail(8);
    return { mode: row.mode, bands, options };
}

function normalizeState(state) {
    if (!objectKeys(state, radios)) fail(8);
    return Object.fromEntries(radios.map(radio => [radio, normalizedRadio(state[radio])]));
}

function same(left, right) {
    return JSON.stringify(normalizeState(left)) === JSON.stringify(normalizeState(right));
}

function requestedState(current, operation) {
    if (!objectKeys(operation, ['kind', 'baseline', 'radio', 'mode', 'bands']) || operation.kind !== 'apply' ||
        !radios.includes(operation.radio) || !['auto', 'band'].includes(operation.mode)) fail(8);
    if (!same(current, operation.baseline)) fail(7);
    if (radios.some(radio => current[radio].mode === 'protected')) fail(8);
    const radio = operation.radio;
    const next = normalizedRadio({ mode: operation.mode, bands: operation.bands, options: current[radio].options });
    return { ...current, [radio]: next };
}

const techNames = { lte: '4G', nr: '5G' };
const nativeLabels = { auto: 'Žádné uzamčení', band: 'Zámek Band' };

const techPanel = (page, radio) => page.locator('.new-program-three-' + techNames[radio] + ':visible');

async function selectMode(page, radio, mode) {
    const row = techPanel(page, radio).locator('.commonControls:visible')
        .filter({ has: page.getByText('Parametry uzamčení', { exact: true }) });
    const selector = row.locator('.el-select:visible');
    if (await selector.count() !== 1) fail(8);
    await selector.click();
    const item = page.getByRole('option', { name: nativeLabels[mode], exact: true });
    await item.waitFor({ state: 'visible', timeout: 3000 });
    if (await item.count() !== 1) fail(8);
    await item.click();
    const selected = row.locator('.el-select-content span[id$="_value"]');
    if (await selected.count() === 1) {
        await selected.filter({ hasText: nativeLabels[mode] }).waitFor({ state: 'visible', timeout: 3000 });
    }
    if (await currentMode(page, techNames[radio]) !== (mode === 'auto' ? 'none' : 'band')) fail(8);
}

async function configFingerprint(page, response) {
    if (response !== undefined && (!response || !response.ok())) fail(8);
    const raw = response ? await response.text() : null;
    if (new URL(page.url()).origin !== ORIGIN) fail(8);
    const parsed = await page.evaluate(async text => {
        if (text === null) {
            // Re-read the same authenticated state that populates the manufacturer's form.
            const r = await fetch('/api/net/lock-freq', { cache: 'no-store', redirect: 'error' });
            if (!r.ok) return null;
            text = await r.text();
        }
        if (text.length > 65536) return null;
        const root = new DOMParser().parseFromString(text, 'text/xml').documentElement;
        if (root.tagName !== 'response') return null;
        const result = {};
        function fields(el) {
            if (!el.children.length) return el.textContent.trim();
            return Array.from(el.children, child => [child.tagName, fields(child)])
                .sort((a, b) => a[0].localeCompare(b[0]));
        }
        for (const radio of ['lte', 'nr']) {
            const info = Array.from(root.children).filter(c => c.tagName === radio + '_info');
            if (info.length !== 1 || !['lock_mode', 'all_bands', 'freq_infos'].every(name =>
                Array.from(info[0].children).filter(c => c.tagName === name).length === 1)) return null;
            const mode = info[0].querySelector('lock_mode').textContent.trim();
            if (!/^\d{1,2}$/.test(mode)) return null;
            result[radio] = { auto: mode === '0', value: fields(info[0]) };
        }
        return result;
    }, raw);
    if (!parsed) fail(8);
    return parsed;
}

async function bandRows(page, radio) {
    const checkboxes = techPanel(page, radio).locator('label.el-checkbox:visible');
    await checkboxes.first().waitFor({ state: 'visible', timeout: 3000 });
    const rows = await checkboxes.evaluateAll((labels, kind) => labels.map(label => {
        const pattern = kind === 'lte' ? /^B(\d{1,3})$/i : /^N(\d{1,3})$/i;
        const number = pattern.exec(label.innerText.trim());
        const input = label.querySelector('input[type=checkbox]');
        if (!number || !input || input.indeterminate) return null;
        if (input.value.toUpperCase() !== number[0].toUpperCase()) return null;
        const row = label.closest('.bandcell_flexbox');
        if (!row || row.querySelectorAll('label.el-checkbox').length !== 1) return null;
        const parts = row.innerText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        const role = parts.length > 1 && parts[0].toUpperCase() === number[0].toUpperCase() &&
            parts.slice(1).every(line => line.replace(/\s/g, '').toLowerCase() === 'pcell+scell');
        const disabled = input.disabled || label.classList.contains('is-disabled') || label.getAttribute('aria-disabled') === 'true';
        return { band: Number(number[1]), checked: input.checked, disabled, standardRole: role };
    }), radio);
    if (!rows.length || rows.includes(null)) fail(8);
    orderedBands(rows.map(item => item.band));
    return rows;
}

function bandSummary(rows, mode) {
    const checked = rows.filter(row => row.checked);
    const options = orderedBands(rows.filter(row => !row.disabled).map(row => row.band));
    if (mode === 'band' && (!checked.length || checked.some(row => row.disabled || !row.standardRole))) {
        return { mode: 'protected', bands: [], options };
    }
    return normalizedRadio({ mode, bands: mode === 'band' ? checked.map(row => row.band) : [], options });
}

async function nativeState(page, fingerprint) {
    const state = {};
    for (const radio of radios) {
        const current = await currentMode(page, techNames[radio]);
        if (!['none', 'band'].includes(current)) {
            state[radio] = { mode: 'protected', bands: [], options: [] };
            continue;
        }
        const mode = current === 'none' ? 'auto' : 'band';
        if ((mode === 'auto') !== fingerprint[radio].auto) fail(7);
        // The official page only displays offered bands after selecting its Band draft.
        if (mode === 'auto') await selectMode(page, radio, 'band');
        state[radio] = bandSummary(await bandRows(page, radio), mode);
        if (mode === 'auto') await selectMode(page, radio, 'auto');
    }
    return normalizeState(state);
}

async function stageChange(page, radio, original, next) {
    if (original.mode !== next.mode) await selectMode(page, radio, next.mode);
    if (next.mode !== 'band') return;
    const rows = await bandRows(page, radio);
    const wanted = new Set(next.bands);
    // Add first to support firmware which prevents clearing the last selected band.
    const changed = rows.filter(row => row.checked !== wanted.has(row.band))
        .sort((a, b) => Number(wanted.has(b.band)) - Number(wanted.has(a.band)));
    for (const { band, disabled } of changed) {
        if (disabled) fail(8);
        const name = new RegExp('^' + (radio === 'lte' ? 'B' : 'N') + band + '$', 'i');
        const control = techPanel(page, radio).locator('label.el-checkbox:visible').filter({ hasText: name });
        if (await control.count() !== 1) fail(8);
        await control.click();
    }
    const staged = bandSummary(await bandRows(page, radio), 'band');
    if (JSON.stringify(staged) !== JSON.stringify(next)) fail(8);
}

async function reopenForm(page) {
    await page.getByText('Připojení k internetu', { exact: true }).first().click();
    await page.getByText('Parametry uzamčení', { exact: true }).first().waitFor({ state: 'hidden', timeout: 5000 });
    return configFingerprint(page, await enterBandPage(page, true));
}

async function saveAndVerify(page, fingerprint, next, radio) {
    const fresh = async () => {
        if (JSON.stringify(await configFingerprint(page)) !== JSON.stringify(fingerprint)) fail(7);
    };
    await fresh();
    const save = page.getByRole('button', { name: 'Uložit', exact: true });
    if (await save.count() !== 1 || !await save.isEnabled()) fail(8);
    const dialog = page.getByRole('dialog').filter({
        has: page.getByText('To může způsobit nedostupnost sítě. Přesto pokračovat?', { exact: true }),
    });
    try {
        await save.click();
        await dialog.waitFor({ state: 'visible', timeout: 4000 });
    } catch {
        fail(9);
    }
    const confirm = dialog.getByRole('button', { name: 'Pokračovat', exact: true });
    if (await confirm.count() !== 1 || !await confirm.isEnabled()) fail(8);
    await fresh();
    try {
        // One confirmation only. A lost acknowledgement is never retried as a write.
        const ack = page.waitForResponse(r => r.url().split('?')[0] === ORIGIN + '/api/net/lock-freq' &&
            r.request().method() === 'POST', { timeout: 5000 }).catch(() => null);
        await confirm.click();
        const reply = await ack;
        if (reply) {
            const text = await reply.text();
            if (!reply.ok() || /<error\b/i.test(text)) fail(9);
        }
        // The radio may take a moment to publish the committed state. Poll only
        // the manufacturer's read endpoint; never resubmit the configuration.
        const until = Date.now() + 4500;
        let persisted = await configFingerprint(page);
        while (JSON.stringify(persisted) === JSON.stringify(fingerprint) && Date.now() < until) {
            await delay(450);
            persisted = await configFingerprint(page);
        }
        if (JSON.stringify(persisted) === JSON.stringify(fingerprint)) fail(9);
        const updated = await reopenForm(page);
        const sibling = radio === 'lte' ? 'nr' : 'lte';
        // Also compare hidden native lock fields on the untouched technology.
        // This catches a sibling being changed even if both radios still display Auto.
        if (JSON.stringify(updated[sibling]) !== JSON.stringify(fingerprint[sibling]) ||
            JSON.stringify(updated[radio]) === JSON.stringify(fingerprint[radio])) fail(9);
        const actual = await nativeState(page, updated);
        if (!same(actual, next) || JSON.stringify(await configFingerprint(page)) !== JSON.stringify(updated)) fail(9);
        return actual;
    } catch {
        fail(9);
    }
}

async function operateForm(page, load, operation) {
    const baseline = await configFingerprint(page, load);
    const current = await nativeState(page, baseline);
    if (JSON.stringify(await configFingerprint(page)) !== JSON.stringify(baseline)) fail(7);
    if (objectKeys(operation, ['kind']) && operation.kind === 'read') return current;
    const next = requestedState(current, operation);
    if (same(current, next)) return current;
    // Discard capability-discovery drafts before editing. The sibling radio is
    // left exactly as the firmware initialized it, including its hidden values.
    if (JSON.stringify(await reopenForm(page)) !== JSON.stringify(baseline)) fail(7);
    await stageChange(page, operation.radio, current[operation.radio], next[operation.radio]);
    return saveAndVerify(page, baseline, next, operation.radio);
}

async function runBandLock(page, password, adminPassword, operation) {
    if (!operation || !['read', 'apply'].includes(operation.kind)) fail(8);
    const load = await openBandSelection(page, password, adminPassword, true);
    return operateForm(page, load, operation);
}

module.exports = { operateForm, requestedState };
if (require.main === module) {
    runLocalBrowser(runBandLock, true).then(state => console.log(JSON.stringify(state))).catch(exitWithError);
}
