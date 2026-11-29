import { cellIdentity, cellTechnology } from './bts-search.mjs?v=15';
import { h5BandSummary, h5CarrierLabel, h5RadioAllowed, h5VisibleCarriers } from './h5-bands.mjs?v=13';

const BAND_NAMES = {
    GSM: '2G',
    'LTE 800': 'B20',
    'LTE 900': 'B8',
    'LTE 1800': 'B3',
    'LTE 2100': 'B1',
    'LTE 2600': 'B7',
    'NR 700': 'N28',
    'NR 1800': 'N3',
    'NR 2100': 'N1',
    'NR 3500': 'N78'
};

const TECHNOLOGIES = [
    { key: 'gsm', name: 'GSM (2G)', area: 'LAC', radio: 'BCH / BSIC' },
    { key: 'lte', name: 'LTE (4G)', area: 'TAC', radio: 'PCI' },
    { key: 'nr', name: 'NR (5G)', area: 'TAC', radio: 'PCI' }
];

export function formatBand(band) {
    return Object.hasOwn(BAND_NAMES, band) ? BAND_NAMES[band] : band;
}

function element(tag, text, styles) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (styles) Object.assign(node.style, styles);
    return node;
}

function cellText(value) {
    return value === undefined || value === null || value === '' ? '—' : String(value);
}

function reported(value) {
    return value !== undefined && value !== null && value !== '' && value !== '-';
}

function labeledValues(values) {
    return values.filter(([, value]) => reported(value))
        .map(([label, value, unit]) => [label, value, unit].filter(part => part !== undefined).join(' '))
        .join(' · ');
}

function createH5Section() {
    const section = element('section');
    section.className = 'bts-h5-connection';
    section.setAttribute('aria-label', 'Spojení H5');
    section.hidden = true;
    const heading = element('div');
    heading.className = 'bts-h5-heading';
    heading.append(element('h3'), element('time'));
    const carriers = element('details');
    carriers.append(element('summary'), element('ul'));
    const lockHost = element('div');
    lockHost.className = 'bts-band-lock-host';
    section.append(heading, element('dl'), element('p'), carriers, lockHost);
    return section;
}

/** The caller supplies only the radio technologies matched to this site by full cell ID. */
export function updateBtsH5Detail(detail, connection) {
    const section = detail.querySelector('.bts-h5-connection');
    const snapshot = connection?.snapshot;
    const matched = snapshot?.state === 'connected' ? [
        ['lte', 'LTE na této BTS', 'ECI', snapshot.lte?.eci],
        ['nr', '5G na této BTS', 'NCI', snapshot.nr?.nci],
    ].filter(([radio, , , id]) => h5RadioAllowed(snapshot.mode, radio) && connection.radios?.includes(radio) && reported(id)) : [];
    if (!matched.length) {
        if (!section.hidden) {
            section.hidden = true;
            section.querySelector('details').open = false;
        }
        return;
    }
    const mode = /^(?:SA|NSA)$/.test(snapshot.mode) ? '5G ' + snapshot.mode : snapshot.mode;
    section.querySelector('h3').textContent = reported(mode) ? 'Spojení H5 · ' + mode : 'Spojení H5';
    const time = section.querySelector('time');
    const stamp = new Date(connection.readAt ?? NaN);
    time.hidden = !Number.isFinite(stamp.getTime());
    if (!time.hidden) {
        time.dateTime = stamp.toISOString();
        time.textContent = 'Odečet ' + stamp.toLocaleTimeString('cs-CZ');
    }
    const rows = [];
    rows.push(['Pásma spojení', h5BandSummary(snapshot) || 'H5 pásmo neuvedla']);
    const signal = labeledValues([['RSRP', snapshot.rsrp, 'dBm'], ['RSRQ', snapshot.rsrq, 'dB'], ['SINR', snapshot.sinr, 'dB']]);
    if (signal) rows.push(['Signál H5', signal]);
    for (const [radio, label, kind, id] of matched) {
        const { pci, tac } = snapshot[radio];
        rows.push([label, labeledValues([[kind, id], ['PCI', pci], ['TAC', tac]])]);
    }
    section.querySelector('dl').replaceChildren(...rows.flatMap(([label, value]) => [element('dt', label), element('dd', value)]));
    const note = section.querySelector('p');
    note.textContent = h5RadioAllowed(snapshot.mode, 'nr') && !reported(snapshot.nr?.nci) && reported(snapshot.nr?.pci)
        ? `5G PCI ${snapshot.nr.pci} · Pro určení 5G vysílače chybí NCI.` : '';
    note.hidden = !note.textContent;

    const carriers = section.querySelector('details');
    const items = [];
    for (const carrier of h5VisibleCarriers(snapshot)) {
        const data = h5CarrierLabel(carrier, snapshot);
        const measurements = labeledValues([['RSRP', carrier.rsrp, 'dBm'], ['RSRQ', carrier.rsrq, 'dB'],
            ['RSSI', carrier.rssi, 'dBm'], ['CINR', carrier.cinr, 'dB']]);
        const parts = [data, measurements].filter(reported);
        if (parts.length) items.push(element('li', parts.join(' · ')));
    }
    carriers.hidden = !items.length;
    if (!items.length) carriers.open = false;
    carriers.querySelector('summary').textContent = `Frekvence hlášených nosných (${items.length})`;
    carriers.querySelector('ul').replaceChildren(...items);
    section.hidden = false;
}

function createCellTable(cells, technology) {
    const hasGsmCid = cells.some(cell => cellText(cell.gsmcid) !== '—');
    const table = element('table', undefined, {
        borderCollapse: 'collapse',
        minWidth: '100%',
        textAlign: 'left'
    });
    const caption = element('caption', technology.name, {
        background: '#eaf3ef',
        color: '#215a4d',
        fontWeight: '700',
        textAlign: 'left',
        padding: '5px 8px'
    });
    const headings = ['Pásmo', 'Cell ID (DEC / HEX)', technology.area, technology.radio];
    if (hasGsmCid) headings.push('GSMCID');
    headings.push('Datum záznamu');
    const head = element('thead', undefined, { background: '#f7f8f5' });
    const headingRow = document.createElement('tr');
    for (const label of headings) {
        const th = element('th', label, {
            padding: '4px 6px',
            whiteSpace: 'nowrap',
            color: '#344841'
        });
        th.scope = 'col';
        headingRow.append(th);
    }
    head.append(headingRow);

    const body = document.createElement('tbody');
    const sortedCells = [...cells].sort((a, b) => (a.band || '').localeCompare(b.band || '', 'cs', { numeric: true }));
    for (const cell of sortedCells) {
        const row = element('tr', undefined, { borderBottom: '1px solid #e0e7e2' });
        const tdStyle = { padding: '4px 6px', whiteSpace: 'nowrap', verticalAlign: 'top' };
        const band = element('td', cellText(formatBand(cell.band)), { ...tdStyle, color: '#215a4d', fontWeight: '700' });
        if (cell.band) band.title = cell.band;

        const { dec, hex } = cellIdentity(cell);
        const identity = element('td', cellText(dec || cell.ci), { ...tdStyle, fontFamily: 'monospace' });
        if (hex) identity.append(element('small', hex, { display: 'block', color: '#4b5563', fontSize: '0.95em' }));
        if (dec && cell.ci && cell.ci !== dec && cell.ci.includes(':')) {
            identity.append(element('small', cell.ci, { display: 'block', color: '#4b5563', fontSize: '0.95em' }));
        }
        row.append(band, identity, element('td', cellText(cell.tac), tdStyle), element('td', cellText(cell.phys), tdStyle));
        if (hasGsmCid) row.append(element('td', cellText(cell.gsmcid), tdStyle));
        row.append(element('td', cellText(cell.datum), tdStyle));
        body.append(row);
    }
    table.append(caption, head, body);
    return table;
}

function createCopyButton(label, value, feedback, fallback) {
    const button = element('button', label, {
        background: '#edf5f1', border: '1px solid #c9dcd3', borderRadius: '7px',
        minHeight: '36px', padding: '6px 10px', cursor: 'pointer', font: 'inherit',
        fontWeight: '600', color: '#215a4d'
    });
    button.type = 'button';
    button.addEventListener('click', async () => {
        try {
            await navigator.clipboard.writeText(value);
            fallback.hidden = true;
            feedback.textContent = 'Zkopírováno do schránky.';
        } catch {
            fallback.value = value;
            fallback.hidden = false;
            fallback.focus();
            fallback.select();
            feedback.textContent = 'Označený text můžete zkopírovat ručně.';
        }
    });
    return button;
}

function addShareControls(footer, shareUrl, feedback, fallback) {
    if (!shareUrl) return;
    let url;
    try {
        url = new URL(shareUrl, document.baseURI);
    } catch {
        return;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return;

    const copy = createCopyButton('Kopírovat odkaz', url.href, feedback, fallback);
    copy.setAttribute('aria-label', 'Kopírovat odkaz na BTS');
    const open = element('a', 'Otevřít odkaz', { color: '#215a4d' });
    open.href = url.href;
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    footer.append(copy, open);
}

export function createBtsDetail(site, { operator, shareUrl, onMeasure, h5Connection } = {}) {
    const detail = element('section', undefined, {
        color: '#18352f', background: '#fff',
        fontSize: '13px', lineHeight: '1.4', textAlign: 'left',
        width: 'min(380px, calc(100vw - 36px))',
        maxHeight: 'min(365px, 44vh)', overflowY: 'auto',
        overscrollBehavior: 'contain'
    });
    detail.className = 'bts-detail';
    const header = element('header', undefined, {
        padding: '12px 38px 8px 14px', background: '#fbfcf9'
    });
    const title = element('h2', site.name || 'Neznámá BTS', {
        margin: '2px 0 0', fontSize: '16px', lineHeight: '1.25', overflowWrap: 'anywhere'
    });
    const operatorName = operator === 'tmobile' ? 'T-Mobile' : 'O2';
    header.append(element('span', operatorName, { color: '#36675a', fontWeight: '700' }), title);

    const feedback = element('div', '', { color: '#344841', paddingInline: '14px' });
    feedback.setAttribute('role', 'status');
    const fallback = element('input', undefined, { boxSizing: 'border-box', width: '100%', padding: '6px 10px', font: 'inherit' });
    fallback.readOnly = true;
    fallback.hidden = true;
    fallback.setAttribute('aria-label', 'Text k ručnímu zkopírování');

    const [lng, lat] = site.coords;
    const coordinates = element('div', undefined, {
        display: 'flex', flexWrap: 'wrap', gap: '4px 12px', alignItems: 'center',
        justifyContent: 'space-between', padding: '4px 14px 10px', background: '#fbfcf9'
    });
    const point = element('div');
    const coordinateText = `${Math.abs(lat).toFixed(6)}° ${lat < 0 ? 'S' : 'N'}, ${Math.abs(lng).toFixed(6)}° ${lng < 0 ? 'W' : 'E'}`;
    const position = element('span', coordinateText, { display: 'block', fontVariantNumeric: 'tabular-nums' });
    point.append(element('span', 'Souřadnice BTS', { fontSize: '12px', color: '#52645d' }), position);
    const coordinateCopy = createCopyButton('Kopírovat', `${lat}, ${lng}`, feedback, fallback);
    coordinateCopy.setAttribute('aria-label', 'Kopírovat souřadnice BTS');
    coordinates.append(point, coordinateCopy);
    if (onMeasure) {
        const measure = element('button', 'Směr k vysílači');
        measure.type = 'button';
        measure.className = 'bts-measure';
        measure.addEventListener('click', () => onMeasure(site));
        coordinates.append(measure);
    }

    const tables = element('div', undefined, {
        overflowX: 'auto', fontSize: '12px'
    });
    tables.tabIndex = 0;
    tables.setAttribute('role', 'region');
    tables.setAttribute('aria-label', 'Přehled buněk BTS');
    for (const technology of TECHNOLOGIES) {
        const cells = site.cells.filter(cell => cellTechnology(cell) === technology.key);
        if (cells.length) tables.append(createCellTable(cells, technology));
    }
    if (!tables.childElementCount) {
        tables.append(element('p', 'Pro tento bod nejsou dostupné údaje o buňkách.', { margin: '8px' }));
    }

    const cells = element('details', undefined, { borderTop: '1px solid #dbe5dd' });
    const summary = element('summary', `Buňky stanice (${site.cells.length}) · GSMweb`, {
        cursor: 'pointer', padding: '10px 14px', fontWeight: '600'
    });
    cells.append(summary, tables);

    const footer = element('footer', undefined, {
        display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between',
        gap: '4px 10px', padding: '6px 14px 10px', borderTop: '1px solid #dbe5dd', fontSize: '12px'
    });
    addShareControls(footer, shareUrl, feedback, fallback);
    const source = element('a', 'GSMweb.cz', { color: '#52645d' });
    source.setAttribute('aria-label', 'Zdroj údajů GSMweb.cz');
    source.href = 'https://gsmweb.cz/';
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
    footer.append(source);
    detail.append(header, createH5Section(), coordinates, feedback, fallback, cells, footer);
    updateBtsH5Detail(detail, h5Connection);
    return detail;
}
