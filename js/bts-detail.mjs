import { cellIdentity, cellTechnology } from './bts-search.mjs?v=15';
import { h5BandSummary, h5CarrierLabel, h5RadioAllowed, h5SignalSummary, h5VisibleCarriers } from './h5-bands.mjs?v=18';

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

function createH5Details() {
    const section = element('section');
    section.className = 'bts-h5-diagnostics';
    section.setAttribute('aria-label', 'Údaje H5');
    section.hidden = true;
    const carriers = element('details');
    carriers.append(element('summary'), element('ul'));
    section.append(element('time'), element('dl'), element('p'), carriers);
    return section;
}

/** The caller supplies only the radio technologies matched to this site by full cell ID. */
export function updateBtsH5Detail(detail, connection) {
    const live = detail.querySelector('.bts-h5-connection');
    const section = detail.querySelector('.bts-h5-diagnostics');
    const snapshot = connection?.snapshot;
    const matched = snapshot?.state === 'connected' ? [
        ['lte', 'LTE na této BTS', 'ECI', snapshot.lte?.eci],
        ['nr', '5G na této BTS', 'NCI', snapshot.nr?.nci],
    ].filter(([radio, , , id]) => h5RadioAllowed(snapshot.mode, radio) && connection.radios?.includes(radio) && reported(id)) : [];
    live.hidden = section.hidden = !matched.length;
    if (!matched.length) {
        section.querySelector('details').open = false;
        return;
    }
    const mode = /^(?:SA|NSA)$/.test(snapshot.mode) ? '5G ' + snapshot.mode : snapshot.mode;
    const bands = h5BandSummary(snapshot);
    const signalSummary = h5SignalSummary(snapshot, { compact: true });
    const summary = ['H5', mode, bands, signalSummary].filter(Boolean).join(' · ');
    if (live.textContent !== summary) live.textContent = summary;
    const time = section.querySelector('time');
    const stamp = new Date(connection.readAt ?? NaN);
    time.hidden = !Number.isFinite(stamp.getTime());
    if (!time.hidden) {
        time.dateTime = stamp.toISOString();
        time.textContent = 'Odečet ' + stamp.toLocaleTimeString('cs-CZ');
    }
    const rows = [];
    rows.push(['Pásma spojení', bands || 'H5 pásmo neuvedla']);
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

export function createBtsDetail(site, { operator, shareUrl, onMeasure, h5Connection, onToggleBands } = {}) {
    const detail = element('section');
    detail.className = 'bts-detail';
    const header = element('header');
    const operatorName = operator === 'tmobile' ? 'T-Mobile' : 'O2';
    header.append(element('span', operatorName), element('h2', site.name || 'Neznámá BTS'));

    const live = element('div');
    live.className = 'bts-h5-connection';
    live.setAttribute('aria-label', 'Aktuální spojení H5');
    const actions = element('div');
    actions.className = 'bts-actions';
    if (onMeasure) {
        const measure = element('button', 'Zaměřit');
        measure.type = 'button';
        measure.className = 'bts-measure';
        measure.setAttribute('aria-label', 'Zaměřit vysílač a změřit vzdálenost');
        measure.addEventListener('click', () => onMeasure(site));
        actions.append(measure);
    }

    const more = element('div');
    more.className = 'bts-more';
    more.id = 'bts-more-' + site.id;
    more.hidden = true;
    const host = element('div');
    host.className = 'bts-band-lock-host';
    host.id = 'bts-bands-' + site.id;
    host.hidden = true;

    const bandsButton = element('button', 'Pásma H5');
    bandsButton.type = 'button';
    bandsButton.className = 'bts-lock-toggle';
    bandsButton.setAttribute('aria-controls', host.id);
    bandsButton.setAttribute('aria-expanded', 'false');
    bandsButton.hidden = true;
    const moreButton = element('button', 'Podrobnosti');
    moreButton.type = 'button';
    moreButton.className = 'bts-more-toggle';
    moreButton.setAttribute('aria-controls', more.id);
    moreButton.setAttribute('aria-expanded', 'false');
    actions.append(bandsButton, moreButton);

    function disclose(panel) {
        const open = panel.hidden;
        more.hidden = !(panel === more && open);
        host.hidden = !(panel === host && open);
        moreButton.setAttribute('aria-expanded', String(!more.hidden));
        bandsButton.setAttribute('aria-expanded', String(!host.hidden));
        onToggleBands?.();
    }
    moreButton.addEventListener('click', () => disclose(more));
    bandsButton.addEventListener('click', () => disclose(host));

    const feedback = element('div');
    feedback.setAttribute('role', 'status');
    const fallback = element('input');
    fallback.readOnly = true;
    fallback.hidden = true;
    fallback.setAttribute('aria-label', 'Text k ručnímu zkopírování');

    const [lng, lat] = site.coords;
    const coordinates = element('div');
    coordinates.className = 'bts-coordinates';
    const point = element('span', `${Math.abs(lat).toFixed(6)}° ${lat < 0 ? 'S' : 'N'}, ${Math.abs(lng).toFixed(6)}° ${lng < 0 ? 'W' : 'E'}`);
    const coordinateCopy = createCopyButton('Kopírovat', `${lat}, ${lng}`, feedback, fallback);
    coordinateCopy.setAttribute('aria-label', 'Kopírovat souřadnice BTS');
    coordinates.append(point, coordinateCopy);

    const tables = element('div', undefined, { overflowX: 'auto', fontSize: '12px' });
    tables.tabIndex = 0;
    tables.setAttribute('role', 'region');
    tables.setAttribute('aria-label', 'Přehled buněk BTS');
    for (const technology of TECHNOLOGIES) {
        const cells = site.cells.filter(cell => cellTechnology(cell) === technology.key);
        if (cells.length) tables.append(createCellTable(cells, technology));
    }
    if (!tables.childElementCount) {
        tables.append(element('p', 'Údaje o buňkách nejsou k dispozici.', { margin: '8px' }));
    }
    const cells = element('details');
    cells.className = 'bts-cells';
    cells.append(element('summary', `Buňky GSMweb (${site.cells.length})`), tables);

    const footer = element('footer');
    addShareControls(footer, shareUrl, feedback, fallback);
    const source = element('a', 'GSMweb.cz');
    source.setAttribute('aria-label', 'Zdroj údajů GSMweb.cz');
    source.href = 'https://gsmweb.cz/';
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
    footer.append(source);
    more.append(createH5Details(), coordinates, cells, footer, feedback, fallback);
    detail.append(header, live, actions, host, more);
    updateBtsH5Detail(detail, h5Connection);
    return detail;
}
