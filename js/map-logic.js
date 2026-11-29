import { createBtsSearch } from './bts-search.mjs?v=15';
import { createBtsDetail, updateBtsH5Detail } from './bts-detail.mjs?v=18';
import { setupH5Map } from './h5-map.mjs?v=20';
import { matchMax6Site } from './max6-site.mjs?v=21';
import { compassHeading, haversineDistance, setupMeasurement } from './measure.mjs?v=19';

const operators = {
    o2: { name: 'O2', file: 'bts-data.json', color: '#1963ae', stroke: '#ffffff' },
    tmobile: { name: 'T-Mobile', file: 'bts-data-tmobile.json', color: '#c00067', stroke: '#ffffff' }
};

let operatorSites = [];
let operatorSitesById = new Map();
let currentOperator = null;
let requestSequence = 0;
const operatorDownloads = new Map();
let search;
let popup;
let popupDetail;
let map;
let servingLinks = [];
let lastH5Reading = null;
let lastH5ReadAt;
let lastMax6Reading = null;
let max6SiteId = null;
const localMax6Map = location.hostname === '127.0.0.1' && Boolean(document.querySelector('meta[name="bts-max6-local"][content="1"]'));
let paintedServingIds = '';
let mapDataReady = false;
let measurement;
const initialParams = new URLSearchParams(location.search);
const followButton = document.getElementById('h5-follow');
let followH5 = !initialParams.has('bts') && !initialParams.has('operator');

function setH5Follow(enabled) {
    followH5 = enabled;
    followButton?.setAttribute('aria-pressed', String(enabled));
}

function pauseH5Focus() {
    setH5Follow(false);
}

function connectionForSite(operator, siteId) {
    const radios = servingLinks.filter(link => link.operator === operator && link.site.id === siteId)
        .map(link => link.radio);
    return radios.length ? { snapshot: lastH5Reading, radios, readAt: lastH5ReadAt } : null;
}

function paintServingSites() {
    if (!map?.getLayer('h5-serving-bts')) return;
    const serving = new Set(servingLinks.filter(link => link.operator === currentOperator).map(link => link.site.id));
    if (max6SiteId) serving.add(max6SiteId);
    const ids = [...serving];
    const key = JSON.stringify(ids);
    if (key === paintedServingIds) return;
    map.setFilter('h5-serving-bts', ids.length
        ? ['in', ['get', 'id'], ['literal', ids]]
        : ['==', ['get', 'id'], '']);
    paintedServingIds = key;
}

function updateMax6Site() {
    const match = currentOperator && matchMax6Site(lastMax6Reading, currentOperator, operatorSites);
    max6SiteId = match?.site?.id ?? null;
    paintServingSites();
    if (popupDetail) syncMax6BandAction(popupDetail);
    if (match) window.dispatchEvent(new CustomEvent('max6-site', {
        detail: { status: match.status, name: match.site?.name }
    }));
}

window.addEventListener('max6-status', ({ detail }) => {
    // Signal readings change every few seconds; the map only needs a new lookup on a handover.
    if (lastMax6Reading?.state === detail?.state && lastMax6Reading?.plmn === detail?.plmn &&
        lastMax6Reading?.nci === detail?.nci) return;
    lastMax6Reading = detail;
    updateMax6Site();
});

const h5Map = setupH5Map({
    getSites: getOperatorSites,
    onServingChange(snapshot, links) {
        servingLinks = links;
        lastH5Reading = snapshot;
        lastH5ReadAt = snapshot ? Date.now() : undefined;
        if (followButton) followButton.hidden = snapshot?.state !== 'connected';
        paintServingSites();
        measurement?.setServing?.(snapshot, links);
        if (popupDetail) {
            const connection = connectionForSite(popupDetail.operator, popupDetail.id);
            if (connection) popupDetail.wasServing = true;
            updateBtsH5Detail(popupDetail.element, connection);
            syncBandLock(popupDetail, connection);
        }
    },
    showSite: showServingSite
});
function pickMeasurementSite(site, operator = currentOperator) {
    return measurement?.pick(site.coords, site.name, { operator, id: site.id });
}
async function showServingSite(operator, site, selected, useForMeasurement = true) {
    if (!mapDataReady || (!selected && !followH5)) return false;
    if (selected && useForMeasurement && pickMeasurementSite(site, operator)) return true;
    if (operator !== currentOperator && !await loadBtsData(operator)) return false;
    if (!connectionForSite(operator, site.id)) return false;
    if (selected) {
        focusBts(site);
        return true;
    }
    if (!followH5) return false;
    if (popupDetail?.wasServing && (popupDetail.operator !== operator || popupDetail.id !== site.id)) closeBtsPopup();
    map.easeTo({ center: site.coords, zoom: Math.max(16, map.getZoom()) });
    return true;
}
document.getElementById('search-input').addEventListener('focus', pauseH5Focus);
setH5Follow(followH5);
followButton?.addEventListener('click', () => {
    setH5Follow(!followH5);
    if (followH5) h5Map.mapReady({ recenter: true });
});

const cuzkServices = 'https://ags.cuzk.gov.cz/arcgis1/rest/services';
const geonamesService = 'https://ags.cuzk.gov.cz/arcgis/services/GEONAMES/Geonames/MapServer/WMSServer';
const czechBounds = [11.9, 48.4, 18.9, 51.1];
const basemaps = {
    basic: {
        url: 'https://ags.cuzk.gov.cz/arcgis1/services/PrehledovaMapa/MapServer/WMSServer' +
            '?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=0&STYLES=&FORMAT=image/png' +
            '&TRANSPARENT=FALSE&CRS=EPSG:3857&WIDTH=256&HEIGHT=256&BBOX={bbox-epsg-3857}',
        minzoom: 5, maxzoom: 19, bounds: [11.930542, 48.229257, 18.964238, 51.359553],
        credit: 'ČÚZK – on-line', link: 'https://geoportal.gov.cz/php/micka/record/basic/CZ-CUZK-WMTS-PM'
    },
    topo: {
        url: `${cuzkServices}/ZTM_WM/MapServer/tile/{z}/{y}/{x}`,
        minzoom: 6, maxzoom: 19, bounds: czechBounds, credit: 'ČÚZK – on-line', link: 'https://geoportal.gov.cz/php/micka/record/basic/CZ-CUZK-WMTS-ZTM_900913'
    },
    aerial: {
        url: `${cuzkServices}/ORTOFOTO_WM/MapServer/tile/{z}/{y}/{x}`,
        minzoom: 6, maxzoom: 20, bounds: czechBounds, credit: 'ČÚZK – on-line', link: 'https://geoportal.gov.cz/php/micka/record/basic/CZ-CUZK-WMTS-ORTOFOTO_900913'
    }
};

function rasterSource({ url, minzoom = 0, maxzoom, bounds }) {
    const source = { type: 'raster', tiles: [url], tileSize: 256, minzoom, maxzoom };
    if (bounds) source.bounds = bounds;
    return source;
}

let geolocateControl = null;
let gpsRequested = false;
let gpsButtonPressed = false;
let gpsFixPending = false;
let measurementRequestedGps = false;
let gpsCoordinates = null;
let manualCoordinates = null;
let userLocationMarker = null;

function setStatus(id, message) {
    document.getElementById(id).textContent = message;
}

function requestMeasurementGps() {
    if (gpsFixPending || measurementRequestedGps) return true;
    measurementRequestedGps = geolocateControl.trigger();
    return measurementRequestedGps;
}

function cancelMeasurementGpsRequest() {
    if (!measurementRequestedGps) return;
    measurementRequestedGps = false;
    gpsFixPending = false;
    geolocateControl.trigger();
    setStatus('position-status', '');
}

function installGeolocation() {
    const control = new maplibregl.GeolocateControl({
        positionOptions: { enableHighAccuracy: true, timeout: 7000, maximumAge: 2000 },
        trackUserLocation: true,
        showUserHeading: true,
        fitBoundsOptions: { maxZoom: 15 }
    });
    geolocateControl = control;
    measurementRequestedGps = false;
    gpsRequested = false;
    gpsFixPending = false;

    control.on('trackuserlocationstart', () => {
        if (control !== geolocateControl) return;
        gpsRequested = true;
        if (!gpsCoordinates) {
            gpsFixPending = true;
            setStatus('position-status', 'Zjišťuji polohu…');
        }
    });
    control.on('trackuserlocationend', () => {
        // This also fires on map panning. Only a GPS button press ends our fix.
        if (control !== geolocateControl || !gpsButtonPressed) return;
        measurementRequestedGps = false;
        gpsFixPending = false;
        gpsCoordinates = null;
        if (nearestMode === 'gps') beginNearestPick();
        setStatus('position-status', '');
    });
    control.on('geolocate', ({ coords }) => {
        if (control !== geolocateControl) return;
        measurementRequestedGps = false;
        gpsFixPending = false;
        gpsCoordinates = [coords.longitude, coords.latitude];
        measurement?.fixGps(gpsCoordinates);
        manualCoordinates = null;
        userLocationMarker?.remove();
        userLocationMarker = null;
        setStatus('position-status', '');
        if (nearestMode === 'gps') refreshNearest();
    });
    control.on('error', (event) => {
        if (control !== geolocateControl) return;
        gpsFixPending = false;
        const denied = event.code === 1;
        if (denied) measurementRequestedGps = false;
        const handledByMeasurement = measurement?.gpsError(event.code);
        if (!manualCoordinates) gpsCoordinates = null;
        if (nearestMode === 'gps') {
            setStatus('position-status', '');
            beginNearestPick(denied ? 'Přístup k poloze je zamítnutý. Klikněte na místo v mapě.'
                : 'Polohu se nepodařilo získat. Klikněte na místo v mapě.');
        } else if (handledByMeasurement || measurement?.targetOrigin) {
            setStatus('position-status', '');
        } else {
            setStatus('position-status', denied
                ? 'Přístup k poloze je zamítnutý. Zadejte souřadnice do hledání.'
                : 'Polohu se nepodařilo získat. Zkuste GPS znovu nebo zadejte souřadnice.');
        }
    });
    map.addControl(control, 'top-right');
}

function initMap() {
    map = new maplibregl.Map({
        container: 'map',
        attributionControl: false,
        style: {
            version: 8,
            sources: { basemap: rasterSource(basemaps.basic) },
            layers: [{ id: 'basemap', type: 'raster', source: 'basemap' }]
        },
        center: [14.42076, 50.08804], // Praha
        zoom: 12,
        minZoom: 5,
        locale: {
            'Map.Title': 'Mapa vysílačů',
            'NavigationControl.ZoomIn': 'Přiblížit',
            'NavigationControl.ZoomOut': 'Oddálit',
            'GeolocateControl.FindMyLocation': 'Moje poloha',
            'GeolocateControl.LocationNotAvailable': 'Poloha není dostupná',
            'Popup.CloseButton': 'Zavřít detail',
            'AttributionControl.ToggleAttribution': 'Zdroje mapy'
        }
    });

    map.on('error', handleBasemapError);
    installGeolocation();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    const centerReadout = document.getElementById('center-coordinates');
    function updateCenter() {
        const { lat, lng } = map.getCenter().wrap();
        centerReadout.textContent = `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
    }
    updateCenter();
    map.on('moveend', updateCenter);
    map.on('resize', () => {
        const origin = measurement?.targetOrigin;
        if (!origin || !framedMeasurementOperator) return;
        const view = map.getContainer().getBoundingClientRect();
        if (framedLandscape !== (view.width > view.height)) frameNearestTargets(origin, nearestSites(origin));
    });
    map.getContainer().addEventListener('click', (event) => {
        if (!event.target.closest('.maplibregl-ctrl-geolocate')) return;
        pauseH5Focus();
        gpsButtonPressed = true;
        queueMicrotask(() => { gpsButtonPressed = false; });
    }, true);

    map.once('style.load', async () => {
        setupMapSwitcher();
        setupOperatorSwitcher();
        measurement = setupMeasurement(map, {
            getPosition: () => nearestOrigin() ?? (manualCoordinates ? { coords: manualCoordinates, gps: false } :
                gpsCoordinates ? { coords: gpsCoordinates, gps: true } : null),
            onTargetOriginChange: refreshNearest,
            requestGps: requestMeasurementGps,
            cancelPendingGps: cancelMeasurementGpsRequest,
            onServingDetail: ({ operator, site }) => showServingSite(operator, site, true, false),
            onStart() {
                pauseH5Focus();
                setStatus('position-status', '');
                setNearestActive(false);
                if (sectorMode) setSectorMode(false);
                closeBtsPopup();
                document.getElementById('map-tools').open = false;
            }
        });
        measurement.setServing?.(lastH5Reading, servingLinks);
        search = createBtsSearch({
            input: document.getElementById('search-input'),
            results: document.getElementById('search-results'),
            clearButton: document.getElementById('search-clear'),
            onSelectBts(site) {
                if (nearestMode === 'pick') useNearestPoint(site.coords);
                else if (!pickMeasurementSite(site)) focusBts(site);
            },
            onSelectCoordinates(lng, lat) {
                if (nearestMode === 'pick') useNearestPoint([lng, lat]);
                else if (!measurement.pick([lng, lat])) setManualCoordinates(lng, lat);
            },
            onStats: showVisitStats
        });

        map.on('click', 'layer-bts-touch', (event) => {
            if (nearestMode === 'pick') return;
            let nearestSite;
            let nearestDistance = Infinity;
            // A visible red point can overlap another tower's larger touch target.
            const servingHits = map.queryRenderedFeatures(event.point, { layers: ['h5-serving-bts'] });
            for (const feature of servingHits.length ? servingHits : event.features) {
                const site = operatorSitesById.get(feature.properties.id);
                if (!site) continue;
                const distance = event.point.dist(map.project(feature.geometry.coordinates));
                if (distance < nearestDistance) {
                    nearestSite = site;
                    nearestDistance = distance;
                }
            }
            if (nearestSite && !pickMeasurementSite(nearestSite)) {
                if (!connectionForSite(currentOperator, nearestSite.id)) pauseH5Focus();
                showBts(nearestSite, false, nearestSite.id === max6SiteId);
            }
        });
        map.on('click', (event) => {
            if (nearestMode === 'pick') {
                useNearestPoint([event.lngLat.wrap().lng, event.lngLat.lat]);
                return;
            }
            if (!map.getLayer('layer-bts-touch') ||
                map.queryRenderedFeatures(event.point, { layers: ['layer-bts-touch'] }).length === 0) {
                measurement.pick([event.lngLat.lng, event.lngLat.lat]);
                clearSectors();
            }
        });
        map.on('mouseenter', 'layer-bts-touch', () => map.getCanvas().style.cursor = 'pointer');
        map.on('mouseleave', 'layer-bts-touch', () => map.getCanvas().style.cursor = '');

        document.getElementById('tools-controls').disabled = false;
        document.getElementById('tools-loading').hidden = true;
        fetch('https://api.counterapi.dev/v1/sydloch-btsmapa/visits/up', { mode: 'no-cors' }).catch(() => {});

        const operator = initialParams.get('operator') === 'tmobile' ? 'tmobile' : 'o2';
        if (await loadBtsData(operator) && initialParams.has('bts')) {
            const site = operatorSitesById.get(initialParams.get('bts'));
            if (site) {
                focusBts(site);
            } else {
                setStatus('data-status', 'BTS z odkazu se v této síti nenašla.');
            }
        }
        mapDataReady = true;
        h5Map.mapReady();
    });
}

async function showVisitStats() {
    try {
        const response = await fetch('https://api.counterapi.dev/v1/sydloch-btsmapa/visits');
        if (!response.ok) throw new Error('Statistiky nejsou dostupné');
        const data = await response.json();
        setStatus('data-status', `Počet načtení mapy: ${data.count}`);
    } catch {
        setStatus('data-status', 'Statistiky návštěv se nepodařilo načíst.');
    }
}

function closeBtsPopup() {
    popup?.remove();
    popup = null;
    popupDetail = null;
}

function syncBandLock(detail, connection) {
    const button = detail.element.querySelector('.bts-lock-toggle');
    const host = detail.element.querySelector('.bts-band-lock-host');
    button.hidden = !connection || document.getElementById('h5-lock-open').hidden;
    if (button.hidden || (detail.releaseBandLock && !host.firstElementChild)) {
        host.hidden = true;
        button.setAttribute('aria-expanded', 'false');
    }
    if (host.hidden) {
        detail.releaseBandLock?.();
        detail.releaseBandLock = null;
    } else if (!detail.releaseBandLock) {
        detail.releaseBandLock = h5Map.mountBandLock(host, detail.operator, detail.id);
    }
}

function syncMax6BandAction(detail) {
    if (!localMax6Map) return;
    const matched = detail.operator === currentOperator && detail.id === max6SiteId;
    if (matched && !detail.max6BandAction) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Pásma MAX6';
        button.setAttribute('aria-controls', 'max6-bands-editor');
        button.addEventListener('click', () => {
            if (popupDetail !== detail || detail.operator !== currentOperator || detail.id !== max6SiteId ||
                document.getElementById('max6-bands-host').hidden) return;
            closeBtsPopup();
            document.getElementById('max6-connection').open = true;
            const toggle = document.getElementById('max6-bands-toggle');
            if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
            toggle.focus({ preventScroll: true });
        });
        detail.element.querySelector('.bts-more-toggle').before(button);
        detail.max6BandAction = button;
    }
    if (detail.max6BandAction) detail.max6BandAction.hidden = !matched;
}

// On a small screen the detail docks above the map credits. Keep the selected
// point in the free area above it, including when following a shared link.
const dockedDetail = matchMedia('(max-width: 650px), (max-height: 480px)');
function showBts(site, focus = false, openSectorDetail = false) {
    closeBtsPopup();
    const h5Connection = connectionForSite(currentOperator, site.id);
    const docked = dockedDetail.matches && (!sectorMode || h5Connection || openSectorDetail);
    if (focus || docked) {
        const offset = docked ? [0, -Math.round(map.getContainer().clientHeight * 0.24)] : [0, 0];
        map.easeTo({ center: site.coords, zoom: focus ? 16 : map.getZoom(), offset });
    }
    if (sectorMode) {
        drawSectors(site);
        if (!h5Connection && !openSectorDetail) return;
    }
    const shareUrl = new URL(location.pathname, location.origin);
    shareUrl.searchParams.set('operator', currentOperator);
    shareUrl.searchParams.set('bts', site.id);
    map.setFilter('selected-bts', ['==', ['get', 'id'], site.id]);
    const element = createBtsDetail(site, {
        operator: currentOperator, shareUrl: shareUrl.href,
        onMeasure: selected => measurement.start(selected, { operator: currentOperator, origin: nearestOrigin() }),
        h5Connection,
        onToggleBands: () => syncBandLock(detail, connectionForSite(detail.operator, detail.id))
    });
    const detail = { element, operator: currentOperator, id: site.id, releaseBandLock: null, wasServing: !!h5Connection };
    popupDetail = detail;
    // MapLibre chooses a popup anchor when the map moves. Recheck it when an
    // expanded station card or the loaded band editor changes the card size.
    const resize = new ResizeObserver(() => {
        if (popupDetail === detail && !dockedDetail.matches) popup.setLngLat(popup.getLngLat());
    });
    popup = new maplibregl.Popup({ maxWidth: 'none', className: 'modern-popup' })
        .on('close', () => {
            resize.disconnect();
            detail.releaseBandLock?.();
            if (popupDetail !== detail) return;
            popupDetail = null;
            map.setFilter('selected-bts', ['==', ['get', 'id'], '']);
        })
        .setLngLat(site.coords)
        .setDOMContent(element)
        .addTo(map);
    resize.observe(element);
    syncBandLock(detail, h5Connection);
    syncMax6BandAction(detail);
}

function focusBts(site) {
    showBts(site, true);
}

function getOperatorSites(operator) {
    if (!operatorDownloads.has(operator)) {
        const download = fetch(operators[operator].file, { cache: 'no-cache' })
            .then((response) => {
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                return response.json();
            })
            .then((sites) => {
                if (!Array.isArray(sites)) throw new Error('Neplatný formát dat BTS');
                return sites;
            })
            .catch((error) => {
                operatorDownloads.delete(operator);
                throw error;
            });
        operatorDownloads.set(operator, download);
    }
    return operatorDownloads.get(operator);
}

async function loadBtsData(operator) {
    const request = ++requestSequence;
    const { name } = operators[operator];
    setStatus('data-status', `Načítám síť ${name}…`);
    let sites;
    try {
        sites = await getOperatorSites(operator);
    } catch (error) {
        if (request === requestSequence) {
            console.error('Načítání BTS selhalo', error);
            setStatus('data-status', `Síť ${name} se nepodařilo načíst. Zkuste ji vybrat znovu.`);
        }
        return false;
    }
    if (request !== requestSequence) return false;

    currentOperator = operator;
    operatorSites = sites;
    renderSites();
    document.querySelectorAll('.operator-btn').forEach((button) => {
        const selected = button.dataset.operator === operator;
        button.classList.toggle('active', selected);
        button.setAttribute('aria-pressed', String(selected));
    });
    return true;
}

function setupOperatorSwitcher() {
    document.querySelectorAll('.operator-btn').forEach((button) => {
        button.addEventListener('click', () => {
            pauseH5Focus();
            loadBtsData(button.dataset.operator);
        });
    });
}

function renderSites() {
    operatorSitesById = new Map(operatorSites.map((site) => [site.id, site]));
    search.setSites(operatorSites);

    const geojson = {
        type: 'FeatureCollection',
        features: operatorSites.map(({ id, coords }) => ({
            type: 'Feature',
            properties: { id },
            geometry: { type: 'Point', coordinates: coords }
        }))
    };
    const operator = operators[currentOperator];
    const source = map.getSource('bts-points');
    if (source) {
        source.setData(geojson);
        map.setPaintProperty('layer-bts-points', 'circle-color', operator.color);
        map.setPaintProperty('layer-bts-points', 'circle-stroke-color', operator.stroke);
    } else {
        map.addSource('bts-points', {
            type: 'geojson',
            data: geojson,
            tolerance: 0,
            attribution: 'Data BTS: <a href="https://gsmweb.cz/">GSMweb.cz</a>'
        });
        map.addLayer({
            id: 'layer-bts-points-bg', type: 'circle', source: 'bts-points',
            paint: { 'circle-radius': 7, 'circle-color': '#ffffff', 'circle-opacity': 0.8 }
        });
        map.addLayer({
            id: 'layer-bts-points', type: 'circle', source: 'bts-points',
            paint: { 'circle-radius': 5, 'circle-color': operator.color, 'circle-stroke-width': 1, 'circle-stroke-color': operator.stroke }
        });
        map.addLayer({
            id: 'h5-serving-bts', type: 'circle', source: 'bts-points',
            filter: ['==', ['get', 'id'], ''],
            paint: { 'circle-radius': 8, 'circle-color': '#d52332', 'circle-stroke-width': 2, 'circle-stroke-color': '#ffffff' }
        });
        map.addLayer({
            id: 'selected-bts', type: 'circle', source: 'bts-points',
            filter: ['==', ['get', 'id'], ''],
            paint: { 'circle-radius': 9, 'circle-color': 'transparent', 'circle-stroke-width': 3, 'circle-stroke-color': '#163b35' }
        });
        map.addLayer({
            id: 'layer-bts-touch', type: 'circle', source: 'bts-points',
            paint: { 'circle-radius': 18, 'circle-color': 'transparent', 'circle-opacity': 0 }
        });
    }

    updateMax6Site();
    closeBtsPopup();
    clearSectors();
    refreshNearest();
    const count = new Intl.NumberFormat('cs-CZ').format(operatorSites.length);
    setStatus('data-status', `${operator.name} · ${count} BTS`);
}

// ====== PŘEPÍNAČ MAPOVÝCH PODKLADŮ ======
let activeBasemap = 'basic';
let lastTileFailure = -Infinity;

function handleBasemapError(event) {
    if (event.sourceId !== 'basemap' || !event.tile) return;
    const source = map.getSource('basemap');
    if (!source || (event.source?.tiles && event.source.tiles[0] !== source.tiles[0])) return;
    const now = performance.now();
    const blocked = [401, 403, 429].includes(event.error?.status);
    const repeated = now - lastTileFailure < 5000;
    lastTileFailure = now;
    if (!blocked && !repeated) return;
    if (activeBasemap === 'basic') {
        queueMicrotask(() => {
            if (source !== map.getSource('basemap')) return;
            switchMapStyle('topo');
            setStatus('basemap-status', 'Přehledová mapa je nedostupná. Přepnuto na topografickou mapu.');
        });
    } else {
        setStatus('basemap-status', 'Mapový podklad se nepodařilo načíst. Jiný můžete vybrat v nástrojích mapy.');
    }
}

function setupMapSwitcher() {
    document.querySelectorAll('.map-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            if (btn.dataset.style !== activeBasemap || document.getElementById('basemap-status').textContent) {
                switchMapStyle(btn.dataset.style);
            }
        });
    });
}

function switchMapStyle(style) {
    activeBasemap = style;
    lastTileFailure = -Infinity;
    setStatus('basemap-status', '');
    document.querySelectorAll('.map-btn').forEach(btn => {
        const selected = btn.dataset.style === style;
        btn.classList.toggle('active', selected);
        btn.setAttribute('aria-pressed', String(selected));
    });
    const withNames = style === 'aerial-labels';
    const provider = basemaps[withNames ? 'aerial' : style];
    if (map.getLayer('place-names')) {
        map.removeLayer('place-names');
        map.removeSource('place-names');
    }
    map.removeLayer('basemap');
    map.removeSource('basemap');
    map.addSource('basemap', rasterSource(provider));
    const firstOverlay = map.getStyle().layers[0]?.id;
    map.addLayer({ id: 'basemap', type: 'raster', source: 'basemap' }, firstOverlay);
    if (withNames) {
        const url = geonamesService + '?service=WMS&version=1.3.0&request=GetMap&layers=22,23,24' +
            '&styles=&format=image/png&transparent=true&crs=EPSG:3857&bbox={bbox-epsg-3857}&width=256&height=256';
        map.addSource('place-names', rasterSource({ url, minzoom: 8, maxzoom: 18, bounds: czechBounds }));
        map.addLayer({ id: 'place-names', type: 'raster', source: 'place-names' }, firstOverlay);
    }
    const credit = document.getElementById('map-provider');
    credit.textContent = provider.credit;
    credit.href = provider.link;
}

// ====== KOMPASOVÁ ROTACE ======
// Vzor dle maplibre-gl-compass: jednoduchý, ověřený přístup
let compassActive = false;
let rafId = null;
let compassTimeout = null;

// Handlery
let compassAbsoluteHandler = null;
let compassFallbackHandler = null;

const HISTORY_SIZE = 12;
let headingHistory = [];
let currentHeading = null;

// Detekce nestability
let lastCalibHintTime = 0;

let previousScreenAngle = null;

// Kruhový klouzavý průměr (sin/cos – správně přes 0°/360°)
function calculateMovingAverage() {
    if (headingHistory.length === 0) return null;

    const sinSum = headingHistory.reduce((s, h) => s + Math.sin(h * Math.PI / 180), 0);
    const cosSum = headingHistory.reduce((s, h) => s + Math.cos(h * Math.PI / 180), 0);
    let avg = Math.atan2(sinSum / headingHistory.length, cosSum / headingHistory.length) * 180 / Math.PI;
    if (avg < 0) avg += 360;
    return avg;
}

// Detekce jitteru (rozptyl > 40° = nekalibrovaný kompas)
function checkStability() {
    if (headingHistory.length < HISTORY_SIZE) return;

    const sinSum = headingHistory.reduce((s, h) => s + Math.sin(h * Math.PI / 180), 0);
    const cosSum = headingHistory.reduce((s, h) => s + Math.cos(h * Math.PI / 180), 0);
    const mean = ((Math.atan2(sinSum, cosSum) * 180 / Math.PI) + 360) % 360;

    let maxDev = 0;
    headingHistory.forEach(h => {
        let diff = Math.abs(h - mean);
        if (diff > 180) diff = 360 - diff;
        if (diff > maxDev) maxDev = diff;
    });

    if (maxDev > 40 && Date.now() - lastCalibHintTime > 15000) {
        lastCalibHintTime = Date.now();
        showCalibrationHint(true);
    }
}

// Společný handler pro oba eventy
function onDeviceOrientation(event) {
    if (!compassActive) return;
    const angle = screen.orientation?.angle ?? window.orientation ?? 0;
    const heading = compassHeading(event, angle);
    if (heading == null) {
        if (event.type === 'deviceorientationabsolute' || event.absolute || Number.isFinite(event.webkitCompassHeading)) {
            currentHeading = null;
            headingHistory = [];
            measurement?.setHeading(true, null);
        }
        return;
    }
    if (angle !== previousScreenAngle) headingHistory = [];
    previousScreenAngle = angle;

    // Pokud přijde absoluteorientation, odpoj relativní (a naopak pro iOS)
    if (event.type === 'deviceorientationabsolute' && event.alpha != null) {
        if (compassFallbackHandler) {
            window.removeEventListener('deviceorientation', compassFallbackHandler, true);
            compassFallbackHandler = null;
        }
    } else if (event.type === 'deviceorientation' && event.webkitCompassHeading != null) {
        if (compassAbsoluteHandler) {
            window.removeEventListener('deviceorientationabsolute', compassAbsoluteHandler, true);
            compassAbsoluteHandler = null;
        }
    }

    headingHistory.push(heading);
    if (headingHistory.length > HISTORY_SIZE) headingHistory.shift();

    currentHeading = calculateMovingAverage();
    measurement?.setHeading(true, currentHeading, Number.isFinite(event.webkitCompassHeading));
    checkStability();
}

let isUserInteracting = false;

// Render loop – 60fps, oddělený od senzorů
function compassRenderLoop() {
    if (!compassActive || !map) {
        rafId = null;
        return;
    }

    if (currentHeading !== null) {
        // setBearing přímo – MapLibre bearing = heading pro "heading-up" režim
        // Během interakce uživatele (zoom/panning) nevnucujeme bearing, aby se mapa netrhala
        const delta = (currentHeading - map.getBearing() + 540) % 360 - 180;
        if (!isUserInteracting && !map.isZooming() && !map.isMoving() && Math.abs(delta) >= 0.5) {
            map.setBearing(currentHeading);
        }

        // Otáčej ciferník kompasu (ring se otáčí opačně = N ukazuje kde je sever)
        const ring = document.getElementById('compass-ring');
        if (ring) {
            ring.style.transform = `rotate(${-currentHeading}deg)`;
        }

        // Zobraz azimut ve stupních
        const degEl = document.getElementById('compass-degree');
        if (degEl) {
            degEl.textContent = Math.round(currentHeading) % 360 + '°';
        }
    }

    rafId = requestAnimationFrame(compassRenderLoop);
}

// Zobrazení upozornění na kalibraci
function showCalibrationHint(show) {
    let hint = document.getElementById('calibration-hint');
    if (show && !hint) {
        hint = document.createElement('div');
        hint.id = 'calibration-hint';
        hint.className = 'ui-overlay';
        hint.style.cssText = 'position:absolute;bottom:20px;left:50%;transform:translateX(-50%);background:rgba(30,58,95,0.92);backdrop-filter:blur(8px);color:white;padding:8px 16px;border-radius:10px;font-size:12px;text-align:center;box-shadow:0 4px 12px rgba(0,0,0,0.3);z-index:2000;max-width:80vw;';
        hint.innerHTML = '🔄 Kompas je nepřesný – zkuste s telefonem udělat osmičku ve vzduchu';
        document.body.appendChild(hint);
        setTimeout(() => { if (hint.parentNode) hint.parentNode.removeChild(hint); }, 6000);
    } else if (!show && hint) {
        hint.parentNode.removeChild(hint);
    }
}

function stopCompass() {
    compassActive = false;
    measurement?.setHeading(false, null);
    currentHeading = null;
    headingHistory = [];

    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    clearTimeout(compassTimeout);
    if (compassAbsoluteHandler) { window.removeEventListener('deviceorientationabsolute', compassAbsoluteHandler, true); compassAbsoluteHandler = null; }
    if (compassFallbackHandler) { window.removeEventListener('deviceorientation', compassFallbackHandler, true); compassFallbackHandler = null; }

    const btn = document.getElementById('compass-btn');
    if (btn) {
        btn.classList.remove('active');
        btn.setAttribute('aria-pressed', 'false');
    }
    const ring = document.getElementById('compass-ring');
    if (ring) ring.style.transform = '';
    const degEl = document.getElementById('compass-degree');
    if (degEl) degEl.textContent = '';
    showCalibrationHint(false);

    if (map) map.easeTo({ bearing: 0, pitch: 0, duration: 500 });
}

function startCompass() {
    compassActive = true;
    measurement?.setHeading(true, null);
    headingHistory = [];
    currentHeading = null;
    lastCalibHintTime = 0;

    const btn = document.getElementById('compass-btn');
    if (btn) {
        btn.classList.add('active');
        btn.setAttribute('aria-pressed', 'true');
    }

    // Spuštění render loop
    rafId = requestAnimationFrame(compassRenderLoop);

    // Připojit oba listenery – automaticky se vybere lepší zdroj
    compassAbsoluteHandler = onDeviceOrientation;
    compassFallbackHandler = onDeviceOrientation;

    window.addEventListener('deviceorientationabsolute', compassAbsoluteHandler, true);
    window.addEventListener('deviceorientation', compassFallbackHandler, true);

    // Timeout – žádná data
    compassTimeout = setTimeout(() => {
        if (compassActive && currentHeading === null) {
            stopCompass();
            setStatus('position-status', 'Prohlížeč neposkytl údaje o směru k severu. Zkontrolujte přístup k senzorům.');
        }
    }, 3500);
}

// Pozastavení při neaktivním okně (šetří baterii)
document.addEventListener('visibilitychange', () => {
    if (!compassActive) return;
    if (document.hidden) {
        if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    } else {
        currentHeading = null;
        headingHistory = [];
        measurement?.setHeading(true, null);
        if (!rafId) rafId = requestAnimationFrame(compassRenderLoop);
    }
});

function setupCompass() {
    const btn = document.getElementById('compass-btn');
    if (!btn) return;

    const isSecure = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (!isSecure) {
        btn.title = 'Kompas vyžaduje HTTPS';
        btn.style.opacity = '0.4';
        btn.addEventListener('click', () => setStatus('position-status', 'Kompas funguje přes HTTPS.'));
        return;
    }

    btn.addEventListener('click', async () => {
        if (compassActive) {
            stopCompass();
        } else {
            if (typeof DeviceOrientationEvent === 'undefined') {
                setStatus('position-status', 'Kompas není v tomto prohlížeči dostupný.');
                return;
            }
            // iOS povolení
            if (typeof DeviceOrientationEvent.requestPermission === 'function') {
                btn.disabled = true;
                try {
                    const p = await DeviceOrientationEvent.requestPermission(true);
                    if (p !== 'granted') {
                        setStatus('position-status', 'Přístup ke kompasu je zamítnutý.');
                        return;
                    }
                } catch {
                    setStatus('position-status', 'Přístup ke kompasu selhal.');
                    return;
                } finally {
                    btn.disabled = false;
                }
            }
            setStatus('position-status', '');
            startCompass();
        }
    });

    // Detekce interakce uživatele (pan/zoom) pro pozastavení kompasu
    if (map) {
        map.on('touchstart', () => isUserInteracting = true);
        map.on('touchend', () => isUserInteracting = false);
        map.on('mousedown', () => isUserInteracting = true);
        map.on('mouseup', () => isUserInteracting = false);
    }
}

// ====== VIZUALIZACE SEKTORŮ ======
let sectorMode = false;
let sectorSite = null;
let sectorMarkers = [];
const SECTOR_COLORS = ['#ef4444', '#22c55e', '#3b82f6']; // červená, zelená, modrá
const SECTOR_LAYER_PREFIX = 'sector-wedge-';
const SECTOR_SOURCE = 'sector-source';

// Vytvoření výseče (wedge) jako GeoJSON polygon
function createWedge(centerLng, centerLat, radiusMeters, startDeg, endDeg) {
    const points = 24;
    const coords = [[centerLng, centerLat]];
    const latFactor = 1 / 111320;
    const lngFactor = 1 / (111320 * Math.cos(centerLat * Math.PI / 180));

    for (let i = 0; i <= points; i++) {
        const angle = startDeg + (endDeg - startDeg) * (i / points);
        const rad = angle * Math.PI / 180;
        const dx = radiusMeters * Math.sin(rad) * lngFactor;
        const dy = radiusMeters * Math.cos(rad) * latFactor;
        coords.push([centerLng + dx, centerLat + dy]);
    }
    coords.push([centerLng, centerLat]); // uzavřít polygon
    return [coords];
}

// Smazání starých sektorů
function clearSectors() {
    sectorSite = null;
    document.getElementById('sector-detail').hidden = true;
    setStatus('sector-message', 'Klikněte na vysílač v mapě.');
    for (let i = 0; i < 6; i++) {
        const layerId = SECTOR_LAYER_PREFIX + i;
        if (map.getLayer(layerId)) map.removeLayer(layerId);
        if (map.getLayer(layerId + '-line')) map.removeLayer(layerId + '-line');
    }
    if (map.getSource(SECTOR_SOURCE)) map.removeSource(SECTOR_SOURCE);

    // Smazání popisků sektorů
    if (typeof sectorMarkers !== 'undefined') {
        sectorMarkers.forEach(m => m.remove());
        sectorMarkers = [];
    }
}

// Výpočet přibližného dosahu podle bandu (v metrech)
function getRadiusByBand(bandName) {
    const ranges = {
        'GSM': 600, 'LTE 800': 500, 'LTE 900': 450,
        'LTE 1800': 350, 'LTE 2100': 300, 'LTE 2600': 250,
        'NR 700': 400, 'NR 1800': 300, 'NR 2100': 250, 'NR 3500': 180
    };
    return ranges[bandName] || 300;
}

// Kreslení sektorů pro danou BTS
function drawSectors(site) {
    clearSectors();
    sectorSite = site;
    document.getElementById('sector-detail').hidden = false;
    const { coords, cells } = site;

    // Extrahuj unikátní sektory z CI (formát "eNodeBID:sectorID" nebo jen číslo)
    const sectorSet = new Map(); // sectorId → { bands: [], color }
    for (const cell of cells ?? []) {
        if (!cell || typeof cell.band !== 'string' || !cell.band.trim()) continue;
        let sectorId = 0;
        const ci = String(cell.ci);
        if (ci.includes(':')) {
            sectorId = parseInt(ci.split(':').pop()) || 0;
        }
        // Omez na 0-2 (3 sektory)
        sectorId = sectorId % 3;

        if (!sectorSet.has(sectorId)) {
            sectorSet.set(sectorId, { bands: [] });
        }
        // Zamezení duplicitám v jednom sektoru
        if (!sectorSet.get(sectorId).bands.includes(cell.band)) {
            sectorSet.get(sectorId).bands.push(cell.band);
        }
    }

    if (sectorSet.size === 0) {
        setStatus('sector-message', site.name + ' · GSMweb u této BTS neuvádí pásma pro schéma sektorů.');
        return;
    }
    setStatus('sector-message', site.name + ' · Schéma pásem. Skutečné azimuty a dosah antén nejsou ověřené.');

    // Adaptivní velikost dle zoomu
    const zoom = map.getZoom();
    const zoomScale = Math.pow(2, 15 - zoom); // při zoom 15 = scale 1

    const features = [];
    const sectorCount = Math.max(sectorSet.size, 1);
    const wedgeAngle = 360 / Math.max(sectorCount, 3) - 10; // 10° mezera mezi sektory

    let idx = 0;
    sectorSet.forEach((data, sectorId) => {
        // Střed sektoru: 0→0°, 1→120°, 2→240° (klasická konfigurace)
        const centerAngle = sectorId * 120;
        const halfAngle = wedgeAngle / 2;
        const startAngle = centerAngle - halfAngle;
        const endAngle = centerAngle + halfAngle;

        // Nejmenší band = nejkratší dosah (vizuálně nejzajímavější)
        const mainBand = data.bands[0];
        const radius = getRadiusByBand(mainBand) * zoomScale;

        const polygon = createWedge(coords[0], coords[1], radius, startAngle, endAngle);

        features.push({
            type: 'Feature',
            properties: {
                color: SECTOR_COLORS[sectorId % 3],
                sectorId: sectorId,
                idx: idx
            },
            geometry: {
                type: 'Polygon',
                coordinates: polygon
            }
        });

        // Výpočet pozice pro popisek (v 60% vzdálenosti od středu ve směru azimutu)
        const labelDist = radius * 0.6;
        const bisectorRad = centerAngle * Math.PI / 180;
        const latFactor = 1 / 111320;
        const lngFactor = 1 / (111320 * Math.cos(coords[1] * Math.PI / 180));
        const labelLng = coords[0] + labelDist * Math.sin(bisectorRad) * lngFactor;
        const labelLat = coords[1] + labelDist * Math.cos(bisectorRad) * latFactor;

        // Formátování pásem na malá písmena
        const labelText = data.bands.map(b => b.toLowerCase()).join(', ');

        // Vytvoření HTML markeru
        const el = document.createElement('div');
        el.className = 'sector-label';
        el.style.color = SECTOR_COLORS[sectorId % 3];
        el.style.background = 'rgba(255, 255, 255, 0.9)';
        el.style.padding = '2px 6px';
        el.style.borderRadius = '4px';
        el.style.fontSize = '10px';
        el.style.fontWeight = 'bold';
        el.style.border = `1px solid ${SECTOR_COLORS[sectorId % 3]}`;
        el.style.whiteSpace = 'nowrap';
        el.style.boxShadow = '0 1px 3px rgba(0,0,0,0.2)';
        el.style.pointerEvents = 'none'; // Aby marker neblokoval kliknutí na mapu pod ním
        el.textContent = labelText;

        const marker = new maplibregl.Marker({ element: el })
            .setLngLat([labelLng, labelLat])
            .addTo(map);

        sectorMarkers.push(marker);

        idx++;
    });

    // Přidej GeoJSON source
    map.addSource(SECTOR_SOURCE, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: features }
    });

    // Přidej vrstvy pod BTS body
    const beforeLayer = map.getLayer('layer-bts-points-bg') ? 'layer-bts-points-bg' : undefined;

    features.forEach((f, i) => {
        // Vyplněná výseč
        map.addLayer({
            id: SECTOR_LAYER_PREFIX + i,
            type: 'fill',
            source: SECTOR_SOURCE,
            filter: ['==', ['get', 'idx'], i],
            paint: {
                'fill-color': f.properties.color,
                'fill-opacity': 0.2
            }
        }, beforeLayer);

        // Obrys výseče
        map.addLayer({
            id: SECTOR_LAYER_PREFIX + i + '-line',
            type: 'line',
            source: SECTOR_SOURCE,
            filter: ['==', ['get', 'idx'], i],
            paint: {
                'line-color': f.properties.color,
                'line-width': 2,
                'line-opacity': 0.6
            }
        }, beforeLayer);
    });
}

function setSectorMode(enabled) {
    const btn = document.getElementById('sector-btn');
    sectorMode = enabled;
    btn.classList.toggle('active', enabled);
    btn.setAttribute('aria-pressed', String(enabled));
    document.getElementById('sector-note').hidden = !enabled;
    if (!enabled) {
        clearSectors();
        return;
    }
    const selected = popupDetail && operatorSitesById.get(popupDetail.id);
    pauseH5Focus();
    measurement?.clear();
    setNearestActive(false);
    document.getElementById('map-tools').open = false;
    if (selected) {
        closeBtsPopup();
        drawSectors(selected);
    }
}

function setupSectors() {
    document.getElementById('sector-btn').addEventListener('click', () => setSectorMode(!sectorMode));
    document.getElementById('sector-close').addEventListener('click', () => setSectorMode(false));
    document.getElementById('sector-detail').addEventListener('click', () => {
        if (sectorSite) showBts(sectorSite, false, true);
    });
}
// ====== NEJBLIŽŠÍ BTS ======
const NEAREST_SOURCE = 'nearest-lines-source';
const NEAREST_LAYER_LINE = 'nearest-lines-layer';
// Stagger ranks and distance labels when sites share a bearing.
const nearestStyles = [
    { color: '#944427', rankOffset: [16, -16], fraction: 0.40 },
    { color: '#267353', rankOffset: [16, 16], fraction: 0.60 },
    { color: '#355b8f', rankOffset: [-16, -16], fraction: 0.78 }
];
const nearestKilometers = new Intl.NumberFormat('cs-CZ', { maximumFractionDigits: 2 });
let nearestMode = null; // pick, point or gps
let nearestPoint = null;
let nearestOriginMarker = null;
let nearestLineOrigin = null;
const nearestMarkers = [];

function formatNearestDistance(distance) {
    return distance < 1000 ? Math.round(distance) + ' m' : nearestKilometers.format(distance / 1000) + ' km';
}

function nearestOrigin() {
    const coords = nearestMode === 'gps' ? gpsCoordinates : nearestPoint;
    return nearestMode && coords ? { coords, gps: nearestMode === 'gps' } : null;
}

function clearNearestLines() {
    if (map.getLayer(NEAREST_LAYER_LINE)) map.removeLayer(NEAREST_LAYER_LINE);
    if (map.getSource(NEAREST_SOURCE)) map.removeSource(NEAREST_SOURCE);
    nearestOriginMarker?.remove();
    nearestOriginMarker = null;
    if (nearestLineOrigin) map.off('moveend', layoutNearestDistances);
    nearestLineOrigin = null;
    for (const { rank, label } of nearestMarkers.splice(0)) {
        rank.remove();
        label.remove();
    }
}

function nearestSites(origin) {
    const nearest = [];
    for (const site of operatorSites) {
        const distance = haversineDistance(...origin, ...site.coords);
        if (nearest.length < 3 || distance < nearest[2].distance) {
            nearest.push({ site, distance });
            nearest.sort((a, b) => a.distance - b.distance);
            if (nearest.length > 3) nearest.pop();
        }
    }
    return nearest;
}

function layoutNearestDistances() {
    if (!nearestLineOrigin) return;
    const origin = map.project(nearestLineOrigin);
    const canvas = map.getCanvas();
    const occupied = [{ x: origin.x, y: origin.y, w: 24, h: 24 }];
    nearestMarkers.forEach(({ rank }, index) => {
        const { x, y } = map.project(rank.getLngLat());
        const [dx, dy] = nearestStyles[index].rankOffset;
        occupied.push({ x, y, w: 20, h: 20 }, { x: x + dx, y: y + dy, w: 24, h: 24 });
    });
    for (const { label } of nearestMarkers) {
        const point = map.project(label.getLngLat());
        const node = label.getElement();
        const w = node.offsetWidth, h = node.offsetHeight;
        const dx = w / 2 + 16, dy = h / 2 + 16;
        const candidates = [[0, 0], [dx, 0], [-dx, 0], [0, -dy], [0, dy],
            [dx, -dy], [-dx, -dy], [dx, dy], [-dx, dy], [2 * dx, 0], [-2 * dx, 0], [0, -2 * dy], [0, 2 * dy]];
        const offset = candidates.find(([ox, oy]) => {
            const x = point.x + ox, y = point.y + oy;
            return x >= w / 2 && x <= canvas.clientWidth - w / 2 && y >= h / 2 && y <= canvas.clientHeight - h / 2 &&
                occupied.every(box => Math.abs(x - box.x) >= (w + box.w) / 2 + 2 || Math.abs(y - box.y) >= (h + box.h) / 2 + 2);
        }) || candidates[0];
        label.setOffset(offset);
        occupied.push({ x: point.x + offset[0], y: point.y + offset[1], w, h });
    }
}

function showNearestLines(origin, nearest, { showOrigin = true } = {}) {
    const features = nearest.map(({ site }, index) => ({
        type: 'Feature', properties: { color: nearestStyles[index].color },
        geometry: { type: 'LineString', coordinates: [origin, site.coords] }
    }));
    const data = { type: 'FeatureCollection', features };
    const source = map.getSource(NEAREST_SOURCE);
    if (source) source.setData(data);
    else {
        map.addSource(NEAREST_SOURCE, { type: 'geojson', data });
        map.addLayer({ id: NEAREST_LAYER_LINE, type: 'line', source: NEAREST_SOURCE,
            paint: { 'line-color': ['get', 'color'], 'line-width': 2.5, 'line-dasharray': [4, 3] }
        }, map.getLayer('layer-bts-points-bg') ? 'layer-bts-points-bg' : undefined);
    }
    if (showOrigin) {
        if (!nearestOriginMarker) {
            const pin = document.createElement('span');
            pin.className = 'nearest-origin';
            pin.setAttribute('aria-hidden', 'true');
            nearestOriginMarker = new maplibregl.Marker({ element: pin }).setLngLat(origin).addTo(map);
        } else nearestOriginMarker.setLngLat(origin);
    } else {
        nearestOriginMarker?.remove();
        nearestOriginMarker = null;
    }
    nearest.forEach(({ site, distance }, index) => {
        const { color, rankOffset, fraction } = nearestStyles[index];
        const labelCoords = origin.map((value, axis) => value + (site.coords[axis] - value) * fraction);
        if (!nearestMarkers[index]) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'nearest-rank';
            button.textContent = String(index + 1);
            button.style.background = color;
            button.addEventListener('click', event => {
                event.stopPropagation();
                selectNearestSite(button.dataset.site);
            });
            const badge = document.createElement('span');
            badge.className = 'nearest-distance';
            badge.style.color = color;
            badge.setAttribute('aria-hidden', 'true');
            nearestMarkers[index] = {
                rank: new maplibregl.Marker({ element: button, offset: rankOffset })
                    .setLngLat(site.coords).addTo(map),
                label: new maplibregl.Marker({ element: badge })
                    .setLngLat(labelCoords).addTo(map)
            };
        } else {
            nearestMarkers[index].rank.setLngLat(site.coords);
            nearestMarkers[index].label.setLngLat(labelCoords);
        }
        const { rank, label } = nearestMarkers[index];
        const formatted = formatNearestDistance(distance);
        const button = rank.getElement();
        button.dataset.site = site.id;
        button.setAttribute('aria-label', `${index + 1}. ${site.name}, ${formatted}`);
        label.getElement().textContent = formatted;
    });
    for (const { rank, label } of nearestMarkers.splice(nearest.length)) {
        rank.remove();
        label.remove();
    }
    if (!nearestLineOrigin) map.on('moveend', layoutNearestDistances);
    nearestLineOrigin = origin;
    layoutNearestDistances();
}

function selectNearestSite(id) {
    const site = operatorSitesById.get(id);
    if (!site) return;
    if (measurement?.targetOrigin) pickMeasurementSite(site);
    else if (nearestMode) focusBts(site);
}

function renderNearestList(list, nearest) {
    nearest.forEach(({ site, distance }, index) => {
        let row = list.children[index];
        if (!row) {
            row = document.createElement('li');
            const button = document.createElement('button');
            button.type = 'button';
            button.append(document.createElement('span'), document.createElement('span'));
            row.append(button);
            list.append(row);
        }
        const button = row.firstElementChild;
        button.dataset.site = site.id;
        button.title = site.name;
        button.children[0].textContent = site.name;
        button.children[1].textContent = formatNearestDistance(distance);
    });
    while (list.children.length > nearest.length) list.lastElementChild.remove();
}

// Fit once when choosing a new target or switching networks. GPS fixes can then
// update the distances while the user pans or zooms independently.
let framedMeasurementOperator = null;
let framedLandscape = false;
function frameNearestTargets(origin, nearest) {
    const bounds = new maplibregl.LngLatBounds(origin, origin);
    for (const { site } of nearest) bounds.extend(site.coords);
    const view = map.getContainer().getBoundingClientRect();
    const panel = document.getElementById('measure-panel').getBoundingClientRect();
    framedLandscape = view.width > view.height;
    // A short, wide screen has more usable map beside the panel than above it.
    const besidePanel = view.height < 410 && view.right - panel.right >= 220;
    const padding = besidePanel
        ? { top: 42, right: 76, bottom: 48, left: Math.ceil(panel.right - view.left) + 38 }
        : { top: 52, right: 64, bottom: Math.min(view.bottom - panel.top + 34, Math.max(24, view.height - 92)), left: 32 };
    map.fitBounds(bounds, {
        padding, maxZoom: 17,
        bearing: map.getBearing(), animate: false
    });
}

function refreshNearest() {
    const origin = measurement?.targetOrigin;
    const panel = document.getElementById('nearest-panel');
    const list = document.getElementById('nearest-list');
    const candidates = document.getElementById('measure-nearest');
    const candidateList = document.getElementById('measure-nearest-list');
    const aim = document.getElementById('nearest-aim');
    if (origin && candidates.hidden) candidates.open = true;
    candidates.hidden = !origin;
    panel.hidden = !nearestMode;
    if (!origin) {
        framedMeasurementOperator = null;
        candidateList.replaceChildren();
    }
    if (!nearestMode) list.replaceChildren();
    aim.hidden = true;
    map.getContainer().classList.toggle('nearest-picking', nearestMode === 'pick');
    document.getElementById('nearest-choose').hidden = !nearestMode || nearestMode === 'pick';
    const position = origin || nearestOrigin()?.coords;
    if (!position) {
        clearNearestLines();
        if (nearestMode) {
            list.replaceChildren();
            setStatus('nearest-status', nearestMode === 'gps' ? 'Zjišťuji polohu…' : 'Klikněte na místo v mapě nebo použijte svou polohu.');
        }
        return;
    }
    const nearest = nearestSites(position);
    const activeList = origin ? candidateList : list;
    const statusId = origin ? 'measure-nearest-status' : 'nearest-status';
    renderNearestList(activeList, nearest);
    if (!nearest.length) {
        clearNearestLines();
        setStatus(statusId, 'Čekám na data vysílačů pro vybranou síť.');
        return;
    }
    showNearestLines(position, nearest, { showOrigin: !origin });
    if (origin) {
        setStatus(statusId, '');
        if (framedMeasurementOperator !== currentOperator) {
            framedMeasurementOperator = currentOperator;
            frameNearestTargets(position, nearest);
        }
    } else {
        aim.dataset.site = nearest[0].site.id;
        aim.hidden = false;
        setStatus(statusId, nearestMode === 'gps' ? 'Vzdálenost od vaší polohy' : 'Vzdálenost od vybraného místa');
    }
}

function beginNearestPick(message) {
    nearestMode = 'pick';
    nearestPoint = null;
    refreshNearest();
    if (message) setStatus('nearest-status', message);
}

function useNearestPoint(coords) {
    nearestMode = 'point';
    nearestPoint = coords;
    refreshNearest();
}

function setNearestActive(active) {
    const toggle = document.getElementById('nearest-btn');
    toggle.classList.toggle('active', active);
    toggle.setAttribute('aria-pressed', String(active));
    if (active) {
        pauseH5Focus();
        measurement?.clear();
        if (sectorMode) setSectorMode(false);
        closeBtsPopup();
        document.getElementById('map-tools').open = false;
    }
    nearestMode = active ? (manualCoordinates ? 'point' : gpsCoordinates ? 'gps' : 'pick') : null;
    nearestPoint = active ? manualCoordinates : null;
    refreshNearest();
}

function setupNearest() {
    document.getElementById('nearest-aim')?.addEventListener('click', event => {
        const origin = nearestOrigin();
        const site = operatorSitesById.get(event.currentTarget.dataset.site);
        if (origin && site) measurement.start(site, { operator: currentOperator, origin });
    });
    document.getElementById('nearest-btn').addEventListener('click', () => setNearestActive(!nearestMode));
    document.getElementById('nearest-close').addEventListener('click', () => setNearestActive(false));
    document.getElementById('nearest-choose').addEventListener('click', () => {
        closeBtsPopup();
        beginNearestPick();
    });
    document.getElementById('nearest-gps').addEventListener('click', () => {
        nearestPoint = null;
        nearestMode = 'gps';
        refreshNearest();
        if (!gpsCoordinates && !gpsFixPending && !geolocateControl.trigger()) {
            beginNearestPick('GPS není k dispozici. Klikněte na místo v mapě.');
        }
    });
    for (const list of document.querySelectorAll('.nearest-list')) {
        list.addEventListener('click', event => selectNearestSite(event.target.closest('button[data-site]')?.dataset.site));
    }
}

window.addEventListener('load', () => {
    try {
        const tools = document.getElementById('map-tools');
        const toggle = tools.querySelector('summary');
        tools.addEventListener('click', event => {
            if (!event.target.closest('.tool-launchers button')) return;
            tools.open = false;
            toggle.focus({ preventScroll: true });
        });
        document.addEventListener('pointerdown', event => {
            if (tools.open && !tools.contains(event.target)) tools.open = false;
        });
        tools.addEventListener('keydown', event => {
            if (event.key === 'Escape' && tools.open) {
                tools.open = false;
                toggle.focus();
            }
        });
        initMap();
        setupCompass();
        setupSectors();
        setupNearest();
    } catch (error) {
        console.error('Spuštění mapy selhalo', error);
        setStatus('data-status', 'Mapu se nepodařilo spustit. Zkuste stránku obnovit.');
    }
}, { once: true });

function setManualCoordinates(lng, lat) {
    // Reset the control through its public lifecycle, including a GPS watch
    // that MapLibre placed in passive mode after the user panned the map.
    if (gpsRequested) {
        const previous = geolocateControl;
        geolocateControl = null;
        map.removeControl(previous);
        installGeolocation();
    }
    gpsCoordinates = null;
    manualCoordinates = [lng, lat];
    userLocationMarker?.remove();
    const element = document.createElement('div');
    element.className = 'manual-gps-dot';
    element.title = 'Ruční poloha';
    userLocationMarker = new maplibregl.Marker({ element }).setLngLat(manualCoordinates).addTo(map);
    closeBtsPopup();
    clearSectors();
    map.flyTo({ center: manualCoordinates, zoom: 16 });
    setStatus('position-status', 'Používám ručně zadanou polohu.');
    if (nearestMode) useNearestPoint(manualCoordinates);
}
