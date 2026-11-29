import { h5CarrierRadio } from './h5-direct.mjs?v=13';
import { channelFrequencyMHz, lteBandForDownlink, radioForBandChannel } from './h5-frequency.mjs';

const mhzFormat = new Intl.NumberFormat('cs-CZ', { useGrouping: false, maximumFractionDigits: 3 });
const unknownRadio = ' (technologii H5 neuvedla)';

function text(value) {
    if (value == null) return '';
    const result = String(value).trim();
    return /^(?:-|--|n\/a|unknown)$/i.test(result) ? '' : result;
}

function bandNumber(raw) {
    return /^(?:(?:4G|5G|LTE|NR)[\s-]*)?(?:BAND[\s-]*)?[Bn]?([1-9]\d{0,2})$/i.exec(text(raw))?.[1];
}

function modeRadio(mode) {
    if (/^(?:LTE|4G|LTE ONLY)$/i.test(mode)) return 'lte';
    if (/^(?:SA|5G SA)$/i.test(mode)) return 'nr';
    return null;
}

export function h5RadioAllowed(mode, radio) {
    const active = modeRadio(mode);
    return !active || active === radio;
}

function bandLabel(raw, radio) {
    const number = bandNumber(raw);
    if (!number) return text(raw);
    if (radio === 'lte') return 'B' + number;
    if (radio === 'nr') return 'n' + number;
    return number + unknownRadio;
}

function carrierInfo(carrier, snapshot) {
    const explicitlyReported = new Set([carrier.radio, h5CarrierRadio(carrier.type, null),
        h5CarrierRadio(null, carrier.band)].filter(value => value === 'lte' || value === 'nr'));
    if (explicitlyReported.size > 1) return { radio: null, label: text(carrier.band) + ' (rozpor v údajích H5)' };
    const [explicit] = explicitlyReported;
    const fromChannel = radioForBandChannel(bandNumber(carrier.band), carrier.arfcn);
    const radio = explicit ?? fromChannel ?? modeRadio(snapshot.mode);
    const band = text(carrier.band) || (radio === 'lte' ? lteBandForDownlink(carrier.arfcn) : null);
    return { radio, label: bandLabel(band, radio) };
}

export function h5VisibleCarriers(snapshot) {
    return (snapshot?.carriers ?? []).filter(carrier => {
        const { radio } = carrierInfo(carrier, snapshot);
        return !radio || h5RadioAllowed(snapshot.mode, radio);
    });
}

export function h5BandSummary(snapshot) {
    if (snapshot?.state !== 'connected') return '';
    const labels = new Set();
    for (const [value, radio] of [[snapshot.lte?.band, 'lte'], [snapshot.nr?.band, 'nr']]) {
        const reported = h5CarrierRadio(null, value) ?? radio;
        if (text(value) && h5RadioAllowed(snapshot.mode, radio) && h5RadioAllowed(snapshot.mode, reported)) {
            labels.add(bandLabel(value, reported));
        }
    }
    for (const carrier of h5VisibleCarriers(snapshot)) {
        const { label } = carrierInfo(carrier, snapshot);
        if (label) labels.add(label);
    }
    if (text(snapshot.band)) {
        const radio = h5CarrierRadio(null, snapshot.band) ?? modeRadio(snapshot.mode);
        const number = bandNumber(snapshot.band);
        if ((!radio || h5RadioAllowed(snapshot.mode, radio)) &&
            (radio || !number || !(labels.has('B' + number) || labels.has('n' + number)))) {
            labels.add(bandLabel(snapshot.band, radio));
        }
    }
    return [...labels].join(' · ');
}

/** A short live readout, without assigning the generic NSA dashboard to a radio. */
export function h5SignalSummary(snapshot, { compact = false } = {}) {
    if (snapshot?.state !== 'connected') return '';
    const measured = (value, low, high) => {
        if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value.trim()))) return null;
        const number = Number(value);
        return Number.isFinite(number) && number >= low && number <= high ? number : null;
    };
    const radios = new Map();
    for (const carrier of h5VisibleCarriers(snapshot)) {
        const rsrp = measured(carrier.rsrp, -160, 0);
        const { radio, label } = carrierInfo(carrier, snapshot);
        if (rsrp === null || !radio) continue;
        const primary = /(?:^|[^A-Z])PCC(?:$|[^A-Z])/i.test(text(carrier.type));
        if (!radios.has(radio) || (primary && !radios.get(radio).primary)) {
            radios.set(radio, { label, rsrp, primary });
        }
    }
    const readings = ['lte', 'nr'].filter(radio => radios.has(radio)).map(radio => {
        const { label, rsrp } = radios.get(radio);
        const technology = radio === 'lte' ? 'LTE' : '5G';
        return compact ? `${technology} ${rsrp} dBm` :
            [technology, label, 'RSRP', rsrp, 'dBm'].filter(value => value !== '').join(' ');
    });
    if (readings.length) return (compact ? 'RSRP ' : '') + readings.join(' · ');
    // H5's Internet dashboard does not identify the measured radio in NSA.
    for (const [field, label, unit, low, high] of [
        ['rsrp', 'RSRP', 'dBm', -160, 0], ['sinr', 'SINR', 'dB', -50, 100], ['rsrq', 'RSRQ', 'dB', -50, 10]
    ]) {
        const value = measured(snapshot[field], low, high);
        if (value !== null) return compact ? `${label} ${value} ${unit}` : `${label} H5 ${value} ${unit}`;
    }
    return '';
}

export function h5CarrierLabel(carrier, snapshot) {
    const { radio, label } = carrierInfo(carrier, snapshot);
    const parts = [text(carrier.type), label];
    const combined = text(carrier.frequencyBandwidth);
    // Keep the modem's readout intact when its units or format are ambiguous.
    const separated = /^(\d+(?:[.,]\d+)?)\s*(MHz|GHz)?\s*\/\s*(\d+(?:[.,]\d+)?)\s*(MHz|kHz)$/i.exec(combined);
    if (separated && (separated[2] || separated[4].toLowerCase() === 'mhz')) {
        const frequency = Number(separated[1].replace(',', '.')) * (separated[2]?.toLowerCase() === 'ghz' ? 1000 : 1);
        parts.push(mhzFormat.format(frequency) + ' MHz', 'šířka ' + separated[3].replace('.', ',') + ' ' + separated[4]);
    } else {
        const frequency = channelFrequencyMHz(radio, carrier.arfcn);
        if (frequency !== null) parts.push(mhzFormat.format(frequency) + ' MHz (z kanálu)');
        if (combined) parts.push('frekvence / šířka dle H5: ' + combined);
    }
    if (text(carrier.arfcn)) parts.push('ARFCN ' + carrier.arfcn);
    if (text(carrier.pci)) parts.push('PCI ' + carrier.pci);
    return parts.filter(Boolean).join(' · ');
}
