import { h5CarrierRadio } from './h5-direct.mjs';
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

export function h5BandSummary(snapshot) {
    if (snapshot?.state !== 'connected') return '';
    const labels = new Set();
    for (const [value, radio] of [[snapshot.lte?.band, 'lte'], [snapshot.nr?.band, 'nr']]) {
        if (text(value)) labels.add(bandLabel(value, h5CarrierRadio(null, value) ?? radio));
    }
    for (const carrier of snapshot.carriers ?? []) {
        const { label } = carrierInfo(carrier, snapshot);
        if (label) labels.add(label);
    }
    if (text(snapshot.band)) {
        const radio = h5CarrierRadio(null, snapshot.band) ?? modeRadio(snapshot.mode);
        const number = bandNumber(snapshot.band);
        if (radio || !number || !(labels.has('B' + number) || labels.has('n' + number))) {
            labels.add(bandLabel(snapshot.band, radio));
        }
    }
    return [...labels].join(' · ');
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
