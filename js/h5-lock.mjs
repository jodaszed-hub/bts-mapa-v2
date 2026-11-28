// These are the reads and batch submission used by the stock GreenPacket Band Lock screen.
const network = '/web/v1/setting/network/';
const tablePath = network + 'ltediscretebandsetting';
const rangeFields = ['StartFreq', 'EndFreq', 'StartEarfcn', 'EndEarfcn'];
const fields = ['NetworkMode', 'BandId', 'IndexId', 'LockTimeout', ...rangeFields];

function error(code) {
    return Object.assign(new Error(code), { code });
}

function technology(radio) {
    if (radio === 'lte') return '4G';
    if (radio === 'nr') return '5G';
    throw error('lock_invalid');
}

function bandNumber(raw, mode) {
    if (typeof raw !== 'string' && typeof raw !== 'number') return null;
    const match = /^([bn]?)([1-9]\d{0,2})$/i.exec(String(raw).trim());
    if (!match || (match[1] && match[1].toLowerCase() !== (mode === '4G' ? 'b' : 'n'))) return null;
    return Number(match[2]);
}

function signature(rows) {
    return JSON.stringify(rows.map(row => JSON.stringify(fields.map(key => row[key] ?? null))).sort());
}

function indexKey(value) {
    const key = String(value ?? '').trim();
    return /^\d+$/.test(key) ? key.replace(/^0+(?=\d)/, '') : key;
}

function identityOf(device) {
    for (const key of ['SerialNumber', 'MacAddress']) {
        const value = device?.[key];
        if (typeof value !== 'string' || !value.trim() || value.length > 128) continue;
        const id = value.trim();
        if (/^(?:[-:0]+|[-:f]+|unknown|n\/a|none|null)$/i.test(id)) continue;
        if (key === 'MacAddress' && !/^(?:[\da-f]{2}[:-]){5}[\da-f]{2}$/i.test(id)) continue;
        return key + '=' + id;
    }
    return null;
}

function inspect(radio, identity, list, choices, status) {
    const mode = technology(radio);
    if (!Array.isArray(list?.Items) || !Array.isArray(choices?.Items) || !choices.Items.length ||
        list.Items.some(row => !row || typeof row !== 'object') ||
        !['string', 'number', 'boolean'].includes(typeof status?.Status)) throw error('lock_unavailable');
    const options = new Map();
    let editable = !!identity;
    for (const raw of choices.Items) {
        const number = bandNumber(raw, mode);
        if (!number || options.has(number)) editable = false;
        else options.set(number, raw);
    }
    const rows = list.Items.filter(row => row.NetworkMode === mode);
    const otherRows = list.Items.filter(row => row.NetworkMode !== mode);
    const selected = new Set();
    // Firmware can use IndexId for deletions; require an unambiguous target across both radios.
    const indexes = new Set(otherRows.map(row => indexKey(row.IndexId)));
    for (const row of rows) {
        const number = bandNumber(row.BandId, mode);
        const index = indexKey(row.IndexId);
        if (!options.has(number) || selected.has(number) ||
            !['string', 'number'].includes(typeof row.IndexId) || !index || indexes.has(index) ||
            ![undefined, null, '', 0, '0'].includes(row.LockTimeout) ||
            rangeFields.some(key => row[key] != null && row[key] !== '')) editable = false;
        if (number !== null) selected.add(number);
        indexes.add(index);
    }
    if (list.Items.some(row => !['4G', '5G'].includes(row.NetworkMode))) editable = false;
    const sorted = set => [...set].sort((a, b) => a - b);
    const view = { radio, available: sorted(options.keys()), selected: sorted(selected),
        mode: rows.length ? 'manual' : 'auto', editable, status: String(status.Status) };
    return { view, rows, options, identity, signature: signature(list.Items),
        otherRules: signature(otherRows) };
}

function selection(desired, options) {
    if (!desired || !['auto', 'manual'].includes(desired.mode) || !Array.isArray(desired.bands)) throw error('lock_invalid');
    const bands = [...new Set(desired.bands)].sort((a, b) => a - b);
    if ((desired.mode === 'auto') !== (bands.length === 0) ||
        bands.length !== desired.bands.length || bands.some(number => !options.has(number))) throw error('lock_invalid');
    return bands;
}

function changes(current, bands) {
    const mode = technology(current.view.radio);
    const items = [];
    if (JSON.stringify(current.view.selected) === JSON.stringify(bands)) return items;
    const byBand = new Map(current.rows.map(row => [bandNumber(row.BandId, mode), row]));
    for (const [number, raw] of current.options) {
        const row = byBand.get(number);
        if (row) {
            const item = Object.fromEntries(fields.map(key => [key, row[key] ?? (key === 'LockTimeout' ? 0 : '')]));
            items.push({ ...item, OperateType: bands.includes(number) ? 'none' : 'delete' });
        } else if (bands.includes(number)) {
            items.push({ NetworkMode: mode, BandId: raw, IndexId: '', StartFreq: '',
                EndFreq: '', StartEarfcn: '', EndEarfcn: '', LockTimeout: 0, OperateType: 'insert' });
        }
    }
    return items;
}

export function createBandLockClient(request) {
    const snapshots = new Map();
    let writing = false;

    async function load(radio) {
        const mode = technology(radio);
        const identity = identityOf(await request('/web/v1/setting/deviceinfo'));
        const table = await request(tablePath);
        const choices = await request(network + 'ltenetworkband?Mode=' + mode);
        const status = await request(network + 'lockbandsettingstatus');
        return inspect(radio, identity, table, choices, status);
    }

    function remember(current) {
        const revision = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
        snapshots.set(current.view.radio, { current, revision });
        // The display/draft must never share mutable lists with the saved baseline.
        return { ...current.view, available: [...current.view.available], selected: [...current.view.selected], revision };
    }

    async function readBandLock(radio) {
        if (writing) throw error('lock_busy');
        return remember(await load(radio));
    }

    async function applyBandLock(snapshot, desired, beforeWrite) {
        if (writing) throw error('lock_busy');
        const saved = snapshots.get(snapshot?.radio);
        if (!saved || saved.revision !== snapshot.revision) throw error('lock_conflict');
        if (!saved.current.view.editable) throw error('lock_protected');
        const bands = selection(desired, saved.current.options);
        writing = true;
        try {
            const current = await load(snapshot.radio);
            if (current.identity !== saved.current.identity || current.signature !== saved.current.signature ||
                JSON.stringify(current.view.available) !== JSON.stringify(saved.current.view.available)) throw error('lock_conflict');
            if (!current.view.editable) throw error('lock_protected');
            const items = changes(current, bands);
            if (!items.length) return remember(current);
            if (identityOf(await request('/web/v1/setting/deviceinfo')) !== current.identity) throw error('lock_conflict');
            beforeWrite?.();
            snapshots.delete(snapshot.radio);
            // One batch for one technology. A timeout may follow a successful write.
            try {
                await request(tablePath, { Items: items });
            } catch (cause) {
                if (['lock_unavailable', 'needs_credentials'].includes(cause.code)) throw cause;
            }
            let verified;
            try { verified = await load(snapshot.radio); } catch { throw error('lock_unverified'); }
            if (verified.identity !== current.identity || !verified.view.editable ||
                verified.otherRules !== current.otherRules ||
                JSON.stringify(verified.view.selected) !== JSON.stringify(bands)) throw error('lock_unverified');
            return remember(verified);
        } finally {
            writing = false;
        }
    }
    return { readBandLock, applyBandLock };
}
