const radians = Math.PI / 180;
const earthRadius = 6371000;
const distanceFormat = new Intl.NumberFormat('cs-CZ', { maximumFractionDigits: 2 });

export function haversineDistance(lng1, lat1, lng2, lat2) {
    const halfLat = (lat2 - lat1) * radians / 2;
    const halfLng = (lng2 - lng1) * radians / 2;
    const h = Math.sin(halfLat) ** 2 + Math.cos(lat1 * radians) * Math.cos(lat2 * radians) * Math.sin(halfLng) ** 2;
    return 2 * earthRadius * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}

export function direction(from, to) {
    const [lng1, lat1] = from;
    const [lng2, lat2] = to;
    const distance = haversineDistance(lng1, lat1, lng2, lat2);
    const delta = (lng2 - lng1) * radians;
    const y = Math.sin(delta) * Math.cos(lat2 * radians);
    const x = Math.cos(lat1 * radians) * Math.sin(lat2 * radians)
        - Math.sin(lat1 * radians) * Math.cos(lat2 * radians) * Math.cos(delta);
    const azimuth = Math.hypot(x, y) < 1e-14 ? null : (Math.atan2(y, x) / radians + 360) % 360;
    return { distance, azimuth };
}

export function formatMeasurement(from, to, compact = false) {
    const { distance, azimuth } = direction(from, to);
    const length = distance < 1000 ? `${Math.round(distance)} m` : `${distanceFormat.format(distance / 1000)} km`;
    if (azimuth === null) return length + ' · směr nelze určit';
    const compass = ['S', 'SV', 'V', 'JV', 'J', 'JZ', 'Z', 'SZ'][Math.round(azimuth / 45) % 8];
    const bearing = `${Math.round(azimuth) % 360}° (${compass})`;
    return compact ? `${length} · ${bearing}` : `${length} · azimut ${bearing} od zeměpisného severu`;
}

// Project the screen's top edge onto the horizontal plane of the Earth's
// east/north/up frame (Device Orientation's intrinsic Z-X'-Y" rotations).
export function compassHeading(event, screenAngle = 0) {
    if (Number.isFinite(event.webkitCompassHeading) && event.webkitCompassHeading >= 0) {
        if (Number.isFinite(event.webkitCompassAccuracy) &&
            (event.webkitCompassAccuracy < 0 || event.webkitCompassAccuracy > 30)) return null;
        return (event.webkitCompassHeading + screenAngle + 360) % 360;
    }
    if (!(event.absolute || event.type === 'deviceorientationabsolute') || !Number.isFinite(event.alpha)) return null;
    const alpha = event.alpha * radians;
    const beta = (event.beta ?? 0) * radians;
    const gamma = (event.gamma ?? 0) * radians;
    const screenX = Math.sin(screenAngle * radians);
    const screenY = Math.cos(screenAngle * radians);
    const x = screenX * Math.cos(gamma);
    const y = screenX * Math.sin(beta) * Math.sin(gamma) + screenY * Math.cos(beta);
    if (!Number.isFinite(x) || !Number.isFinite(y) || Math.hypot(x, y) < .15) return null;
    return (Math.atan2(x, y) / radians - alpha / radians + 720) % 360;
}

export function turnGuidance(azimuth, heading) {
    if (!Number.isFinite(azimuth) || !Number.isFinite(heading)) return '';
    const delta = (azimuth - heading + 540) % 360 - 180;
    if (Math.abs(delta) <= 5) return 'Telefon míří k cíli';
    return `Otočte telefon ${delta > 0 ? 'doprava' : 'doleva'} o ${Math.round(Math.abs(delta))}°`;
}

export function setupMeasurement(map, { getPosition, requestGps, cancelPendingGps, onStart, onServingDetail, onTargetOriginChange }) {
    const toggle = document.getElementById('measure-btn');
    const panel = document.getElementById('measure-panel');
    const text = document.getElementById('measure-result');
    const mobileText = document.getElementById('measure-mobile-result');
    const options = document.getElementById('measure-options');
    const controls = document.getElementById('measure-controls');
    const target = document.getElementById('measure-target');
    const serving = document.getElementById('measure-serving');
    const servingActions = document.getElementById('measure-serving-actions');
    const gps = document.getElementById('measure-gps');
    const fromButton = document.getElementById('measure-from');
    const toButton = document.getElementById('measure-to');
    let state = null;
    let targetOrigin = null;
    let h5Connected = false;
    let servingLinks = [];
    let a;
    let b;
    let heading = null;
    let magnetic = false;
    let compassOn = false;
    let compassStartedFor = null;
    let frameOnHeading = false;
    let previewVisible = false;
    const frameButton = document.getElementById('measure-frame');
    const aim = document.getElementById('measure-aim');
    const compass = document.getElementById('measure-compass');
    const arrow = document.getElementById('measure-arrow');
    const turn = document.getElementById('measure-turn');
    const mapCompass = document.getElementById('compass-btn');

    function setOptions(open) {
        if (!open && document.activeElement && controls.contains(document.activeElement) && options.getClientRects().length) {
            options.focus({ preventScroll: true });
        }
        options.setAttribute('aria-expanded', String(open));
    }
    options.addEventListener('click', () => setOptions(options.getAttribute('aria-expanded') !== 'true'));
    function setResult(full, short) {
        if (text.textContent !== full) text.textContent = full;
        if (mobileText.textContent !== short) mobileText.textContent = short;
    }

    function matchesTarget(link) {
        return link.operator === state.station.operator && link.site.id === state.station.id;
    }
    function refreshServing() {
        if (!serving || !servingActions) return;
        const visible = h5Connected && !!state?.station && state.picking !== 'to';
        const matches = visible ? servingLinks.filter(matchesTarget) : [];
        let message = '';
        if (visible) {
            if (matches.length) message = 'H5 je připojená k cílové BTS (' + matches.map(link => link.label).join(' a ') + ').';
            else if (servingLinks.length) message = 'H5 hlásí připojení k jiné BTS (' + servingLinks.map(link => link.label).join(' a ') + ').';
            else message = 'Polohu připojené BTS se zatím nepodařilo ověřit.';
        }
        if (serving.textContent !== message) serving.textContent = message;
        serving.hidden = !visible;
        servingActions.hidden = !matches.length;
    }
    document.getElementById('measure-serving-detail')?.addEventListener('click', () => {
        const link = state?.station && servingLinks.find(matchesTarget);
        if (h5Connected && link) onServingDetail?.(link);
    });

    function updateAim() {
        compass.hidden = !state?.from || !state?.to || !!state.picking;
        frameButton.hidden = compass.hidden;
        compass.textContent = compassOn ? 'Vypnout kompas' : 'Zamířit kompasem';
        const bearing = compass.hidden ? null : direction(state.from, state.to).azimuth;
        let message = compassOn && Number.isFinite(bearing) ? turnGuidance(bearing, heading) : '';
        if (message && magnetic) message += ' · podle magnetického severu';
        if (!message && compassOn && Number.isFinite(bearing)) message = 'Čekám na kompas. Držte telefon naplocho.';
        if (turn.textContent !== message) turn.textContent = message;
        arrow.hidden = !Number.isFinite(bearing) || !Number.isFinite(heading) || !compassOn;
        if (!arrow.hidden) arrow.style.transform = `rotate(${Math.round(bearing - heading)}deg)`;
        aim.hidden = !message;
    }

    function marker(existing, point, label) {
        if (!point) {
            existing?.remove();
            return null;
        }
        if (existing) return existing.setLngLat(point);
        const node = document.createElement('span');
        node.className = 'measure-marker';
        node.textContent = label;
        return new maplibregl.Marker({ element: node }).setLngLat(point).addTo(map);
    }
    function lineCoordinates(from, to) {
        // Draw the shorter path when a pair crosses the date line.
        return [from, [from[0] + ((to[0] - from[0] + 540) % 360 - 180), to[1]]];
    }
    function frame(bearing = map.getBearing(), animate = true) {
        if (!state?.from || !state.to) return;
        const [start, end] = lineCoordinates(state.from, state.to);
        const bounds = new maplibregl.LngLatBounds(start, start).extend(end);
        const limits = map.getContainer().getBoundingClientRect();
        const covered = Math.max(45, limits.bottom - panel.getBoundingClientRect().top + 18);
        const bottom = Math.min(covered, Math.max(40, limits.height - 90));
        map.fitBounds(bounds, { padding: { top: 50, right: 62, bottom, left: 24 }, maxZoom: 17, bearing, animate });
    }
    function drawLine(from, to) {
        const source = map.getSource('measure-line');
        const data = { type: 'FeatureCollection', features: [] };
        if (from && to) data.features.push({ type: 'Feature', properties: {},
            geometry: { type: 'LineString', coordinates: lineCoordinates(from, to) } });
        if (source) source.setData(data);
        else {
            map.addSource('measure-line', { type: 'geojson', data });
            map.addLayer({ id: 'measure-line', type: 'line', source: 'measure-line',
                paint: { 'line-color': '#752d79', 'line-width': 3, 'line-dasharray': [2, 1.2] } });
        }
    }
    function showTarget(preview = '') {
        const name = state?.name ? 'B · ' + state.name : '';
        target.textContent = [name, preview].filter(Boolean).join(' · ');
        target.hidden = !target.textContent;
    }
    function render(fit = false) {
        previewVisible = false;
        panel.hidden = !state;
        updateAim();
        refreshServing();
        toggle.classList.toggle('active', !!state);
        toggle.setAttribute('aria-pressed', String(!!state));
        map.getContainer().classList.toggle('is-measuring', !!state?.picking);
        a = marker(a, state?.from, 'A');
        b = marker(b, state?.to, 'B');
        showTarget();
        if (state) {
            const { from, to, picking } = state;
            drawLine(from, to);
            if (picking === 'from') setResult('Klikněte na místo antény (bod A) nebo použijte GPS.', 'Klepněte na místo antény (A)');
            else if (picking === 'to') setResult('Vyberte blízký vysílač nebo jiné místo v mapě (bod B).', 'Vyberte BTS nebo cíl v mapě (B)');
            else setResult(formatMeasurement(from, to), formatMeasurement(from, to, true));
            fromButton.hidden = picking === 'from';
            toButton.hidden = picking === 'to' || !from;
            if (fit && from && to) frame(heading ?? map.getBearing());
        } else if (map.getSource('measure-line')) {
            map.removeLayer('measure-line');
            map.removeSource('measure-line');
        }
        const origin = state?.picking === 'to' ? state.from : null;
        if (origin?.[0] !== targetOrigin?.[0] || origin?.[1] !== targetOrigin?.[1]) {
            targetOrigin = origin;
            onTargetOriginChange?.(origin);
        }
    }

    function start(site, { operator, origin } = {}) {
        const pos = origin ?? (state?.from ? { coords: state.from, gps: state.gps } : getPosition());
        onStart();
        setOptions(false);
        const from = pos?.coords ?? null;
        const to = site?.coords ?? null;
        state = { from, to, name: site?.name ?? '', gps: pos?.gps ?? false,
            station: site && operator ? { operator, id: site.id } : null,
            picking: !from ? 'from' : to ? null : 'to' };
        if (!from && !site) useGps();
        else render(true);
    }
    function pick(point, name = '', station = null) {
        if (!state?.picking) return false;
        setOptions(false);
        if (state.picking === 'from') {
            cancelPendingGps?.();
            state.from = point;
            state.gps = false;
            state.picking = state.to ? null : 'to';
        } else {
            state.to = point;
            state.name = name;
            state.station = station;
            state.picking = null;
        }
        render(true);
        return true;
    }
    function fixGps(point) {
        if (!state?.gps) return;
        const first = !state.from || state.picking === 'from';
        state.from = point;
        if (state.picking === 'from') state.picking = state.to ? null : 'to';
        render(first);
    }
    function clear() {
        if (!state) return;
        cancelPendingGps?.();
        state = null;
        frameOnHeading = false;
        if (compassStartedFor && compassOn) mapCompass.click();
        render();
    }
    toggle.addEventListener('click', () => state ? clear() : start());
    document.getElementById('measure-close').addEventListener('click', clear);
    fromButton.addEventListener('click', () => {
        setOptions(false);
        state.gps = false;
        state.picking = 'from';
        render();
    });
    toButton.addEventListener('click', () => {
        setOptions(false);
        state.picking = 'to';
        render();
    });
    function useGps(position) {
        state.gps = true;
        state.picking = 'from';
        if (position?.gps) fixGps(position.coords);
        else {
            render();
            setResult('Zjišťuji polohu. Bod A můžete vybrat i v mapě.', 'Hledám GPS. Bod A můžete vybrat v mapě.');
            if (!requestGps()) gpsError();
        }
    }
    gps.addEventListener('click', () => {
        setOptions(false);
        useGps(getPosition());
    });
    function gpsError(code) {
        if (!state?.gps) return false;
        // A position watch can deliver another fix after POSITION_UNAVAILABLE or TIMEOUT.
        if (code === 2 || code === 3) return true;
        state.gps = false;
        if (state.picking === 'from') {
            render();
            setResult('Polohu GPS se nepodařilo získat. Klikněte na místo antény (bod A).', 'GPS nedostupná. Klepněte na místo antény (A).');
        }
        return true;
    }
    map.on('mousemove', ({ lngLat }) => {
        if (!state?.picking) return;
        const point = [lngLat.lng, lngLat.lat];
        const from = state.picking === 'from' ? point : state.from;
        const to = state.picking === 'to' ? point : state.to;
        if (!from || !to) return;
        drawLine(from, to);
        showTarget('Náhled · ' + formatMeasurement(from, to));
        previewVisible = true;
    });
    map.on('mouseout', () => {
        if (previewVisible && state?.picking) {
            drawLine(state.from, state.to);
            showTarget();
        }
        previewVisible = false;
    });
    frameButton.addEventListener('click', () => {
        setOptions(false);
        frame(heading ?? map.getBearing(), false);
    });
    map.on('dragstart', () => { frameOnHeading = false; });
    compass.addEventListener('click', () => {
        setOptions(false);
        compassStartedFor = compassOn ? null : state;
        mapCompass.click();
    });
    mapCompass.addEventListener('click', event => {
        if (event.isTrusted) compassStartedFor = null;
    });
    return { start, pick, fixGps, clear, gpsError,
        setServing(snapshot, links) {
            h5Connected = snapshot?.state === 'connected';
            servingLinks = links;
            refreshServing();
        },
        setHeading(active, value, useMagnetic = false) {
            if (active && !compassOn) frameOnHeading = true;
            // A permission prompt can complete after the user leaves measurement.
            if (active && !compassOn && compassStartedFor && compassStartedFor !== state) {
                queueMicrotask(() => {
                    if (compassOn && compassStartedFor && compassStartedFor !== state) mapCompass.click();
                });
            }
            if (!active) compassStartedFor = null;
            compassOn = active;
            heading = value;
            magnetic = useMagnetic;
            if (state) {
                updateAim();
                if (frameOnHeading && state.from && state.to && !state.picking && Number.isFinite(heading)) {
                    frameOnHeading = false;
                    frame(heading, false);
                }
            }
        },
        get active() { return !!state; },
        get targetOrigin() { return targetOrigin; } };
}
