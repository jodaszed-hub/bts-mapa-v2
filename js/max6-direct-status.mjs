import { channelFrequencyMHz, lteBandForDownlink } from './h5-frequency.mjs';

function field(response, tag) {
    return response?.getElementsByTagName(tag)[0]?.textContent.trim() ?? '';
}

function carrierLines(signal) {
    const bands = field(signal, 'band');
    const rows = [];
    const seen = new Set();
    const entry = /(\d{1,3}(?:\.\d{1,2})?)\s*MHz\s*@\s*(\d{1,7})\s*\(\s*([NB])([1-9]\d{0,2})\s*\)/gi;
    for (const [, width, rawChannel, letter, band] of bands.matchAll(entry)) {
        const nr = letter.toUpperCase() === 'N';
        const name = (nr ? 'n' : 'B') + band;
        const channel = Number(rawChannel);
        const key = name + '/' + channel;
        if (seen.has(key)) continue;
        seen.add(key);
        const parts = [name];
        if (nr || lteBandForDownlink(channel) === Number(band)) {
            const mhz = channelFrequencyMHz(nr ? 'nr' : 'lte', channel);
            if (mhz !== null) parts.push(mhz + ' MHz');
        }
        parts.push('kanál ' + channel, 'šířka ' + width + ' MHz');
        rows.push('  ' + parts.join(' · '));
    }
    return rows;
}

// Project the two XML responses onto the same public fields as the local reader.
export function max6Snapshot(signal, info) {
    const lines = [];
    const mode = field(info, 'workmode');
    const plmn = field(signal, 'plmn');
    const network = [];
    if (/^[\w /-]{1,24}$/.test(mode)) network.push(mode);
    if (/^\d{5,6}$/.test(plmn)) network.push('PLMN ' + plmn);
    if (network.length) lines.push(network.join(' · '));

    const hex = field(signal, 'cell_id');
    const id = /^(?:0x)?[a-f\d]{1,16}$/i.test(hex) ? Number.parseInt(hex, 16) : 0;
    const hasCell = id > 0 && id < 2 ** 36;
    const standalone = mode.toUpperCase() === 'NR-5GC';
    if (hasCell) lines.push((standalone ? '5G NCI ' : 'ID buňky ') + id + ' (hex ' + hex + ')');

    const carriers = carrierLines(signal);
    if (carriers.length) lines.push('Připojené frekvence', ...carriers);
    for (const [label, prefix] of [['5G', 'nr'], ['LTE', '']]) {
        const parts = [label];
        for (const [name, unit] of [['rsrp', 'dBm'], ['rsrq', 'dB'], ['sinr', 'dB']]) {
            const raw = field(signal, prefix + name);
            const metric = /^([+-]?\d+(?:\.\d+)?)\s*(dBm?)$/i.exec(raw);
            if (metric && metric[2].toLowerCase() === unit.toLowerCase()) {
                parts.push(name.toUpperCase() + ' ' + metric[1] + ' ' + unit);
            }
        }
        if (parts.length > 1) lines.push(parts.join(' · '));
    }
    if (!carriers.length) lines.push('Anténa zatím nehlásí připojené frekvence.');

    const result = { state: hasCell || carriers.length ? 'connected' : 'disconnected', lines };
    if (/^\d{5,6}$/.test(plmn)) result.plmn = plmn;
    if (standalone && hasCell) result.nci = String(id);
    return result;
}
