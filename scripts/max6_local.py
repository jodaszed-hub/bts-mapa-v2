#!/usr/bin/env python3
"""Serve the map and its local MAX6 reader on Linux loopback."""
from contextlib import suppress
from html import escape
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import secrets
import shutil
import threading
import time
from urllib.parse import parse_qs

import max6_band_lock as band_lock
from max6_admin_store import Max6AdminStore
from max6_commission import BAND_MODES, admin_band_modes, commission
from max6_console import ConsoleError, SETUP_NOTICE, describe, find_antenna, value
from max6_session import Max6Error, SESSION_EXPIRED

BIND = ('127.0.0.1', 8766)
MAP = '/?max6=1'
SETUP = '/max6/setup'
SIGN_IN = '/max6/sign-in'
READY = '/api/max6/ready'
BAND_API = '/api/max6/band-lock'
PAGES_ORIGIN = 'https://jodaszed-hub.github.io'
ROOT = Path(__file__).resolve().parents[1]
ASSET = re.compile(r'/(?:js/[\w-]+\.m?js|css/[\w-]+\.css|bts-data(?:-tmobile)?\.json)', re.ASCII)
MIME = {'.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json'}
CHANGED = 'Anténa se změnila nebo přihlášení vypršelo. Otevřete připojení znovu.'


def verified_unit():
    name, unit = find_antenna(None)
    unit.pinned_mac = unit.current_peer()
    # Verify the model once more on a TCP connection pinned to that same physical peer.
    if not unit.pinned_mac or not unit.identify():
        raise Max6Error('Připojenou MAX6 nelze jednoznačně ověřit.')
    return (name, unit.address, unit.pinned_mac), unit


def same_unit(identity):
    actual, unit = verified_unit()
    if actual != identity or not actual[2] or unit.factory_default is not False:
        raise Max6Error(CHANGED, 'stale')
    return unit


def renew_session(unit, identity, password):
    unit.close()
    fresh = same_unit(identity)
    try:
        fresh.login(password)
    except Max6Error:
        fresh.close()
        raise
    return fresh


class LocalMax6:
    def __init__(self):
        self.lock = threading.RLock()
        self.tickets = {}
        self.band_tickets = {}
        self.session = None
        self.identity = None
        self.user_password = None
        self.band_info = ''
        self.store = Max6AdminStore()

    def close(self):
        with self.lock:
            if self.session is not None:
                self.session.close()
            self.session = None
            self.identity = None
            self.user_password = None
            self.band_info = ''
            self.band_tickets.clear()

    def form(self):
        with self.lock:
            identity, unit = verified_unit()
            now = time.monotonic()
            self.tickets = {k: v for k, v in self.tickets.items() if v[2] > now}
            if len(self.tickets) >= 24:
                self.tickets.pop(next(iter(self.tickets)))
            nonce = secrets.token_urlsafe(32)
            self.tickets[nonce] = (identity, unit.factory_default, now + 600)
            return nonce, unit.factory_default is True

    def connect(self, nonce, password, setup, bands):
        with self.lock:
            ticket = self.tickets.pop(nonce, None)
            if not ticket or ticket[2] <= time.monotonic():
                raise Max6Error(CHANGED, 'stale')
            identity, unit = verified_unit()
            if ticket[:2] != (identity, unit.factory_default):
                raise Max6Error(CHANGED, 'stale')
            if setup != (unit.factory_default is True):
                raise Max6Error('Při prvním připojení tovární MAX6 potvrďte zprovoznění.', 'setup')
            self.close()
            if setup:
                commission(unit, password)
                after, unit = verified_unit()
                if after != identity or unit.factory_default is not False:
                    raise Max6Error('Po prvním nastavení se nepodařilo ověřit stejnou MAX6.', 'stale')
            unit.login(password)
            band_info = ''
            admin = self.store.get() if bands else None
            if admin:
                # Verify the label password first; a rejected password must never trigger a second login.
                try:
                    modes = admin_band_modes(unit, password, admin)
                    band_info = f"Uzamčení při připojení · 4G {BAND_MODES[modes['lte']]} · 5G {BAND_MODES[modes['nr']]}"
                except Max6Error as err:
                    if err.code == 'user_rejected':
                        unit.close()
                        raise
                    band_info = ('MAX6 odmítla uložené admin heslo. Stav uzamčení pásem není k dispozici.'
                                 if err.code == 'admin_rejected' else 'Stav uzamčení pásem se nepodařilo načíst.')
                # The native interface can invalidate the reader's existing session.
                try:
                    unit.get('device/signal')
                except Max6Error as err:
                    if err.code == 'device_changed':
                        unit.close()
                        raise Max6Error(CHANGED, 'stale') from None
                    if err.code != '100003' and err.code not in SESSION_EXPIRED:
                        unit.close()
                        raise
                    unit = renew_session(unit, identity, password)
            self.session = unit
            self.identity = identity
            self.user_password = password
            self.band_info = band_info
            self.tickets.clear()

    def _band_peer(self):
        if self.session is None or not self.user_password:
            raise band_lock.BandError('needs_credentials')
        try:
            return same_unit(self.identity)
        except (ConsoleError, Max6Error, OSError) as err:
            self.close()
            if getattr(err, 'code', None) == 'stale':
                raise band_lock.BandError('conflict', CHANGED) from None
            raise band_lock.BandError('unavailable') from None

    def _check_radio_session(self, *, after_native=False):
        try:
            self.session.get('device/signal')
            return
        except Max6Error as err:
            if err.code == 'device_changed':
                self.close()
                raise band_lock.BandError('conflict', CHANGED) from None
            if err.code != '100003' and err.code not in SESSION_EXPIRED:
                raise band_lock.BandError('unavailable') from None
            if not after_native and err.code == '100003':
                self.close()
                raise band_lock.BandError('needs_credentials') from None
        try:
            self.session = renew_session(self.session, self.identity, self.user_password)
            self.session.get('device/signal')
        except (ConsoleError, Max6Error, OSError) as err:
            self.close()
            if getattr(err, 'code', None) in ('device_changed', 'stale'):
                raise band_lock.BandError('conflict', CHANGED) from None
            raise band_lock.BandError('needs_credentials') from None

    def bands(self, form=None):
        with self.lock:
            operation = {'kind': 'read'}
            now = time.monotonic()
            self.band_tickets = {k: v for k, v in self.band_tickets.items() if v[1] > now}
            if form is not None:
                ticket = self.band_tickets.pop(band_lock.form_nonce(form), None)
                if not ticket or self.identity != ticket[0]:
                    raise band_lock.BandError('conflict')
                operation = band_lock.apply_operation(form, ticket[2])
            self._band_peer()
            self._check_radio_session()
            admin = self.store.get()
            if not admin:
                raise band_lock.BandError('admin_missing')
            if form is not None:
                self.band_tickets.clear()
                self.band_info = ''
            try:
                state = band_lock.native_state(self.session, self.user_password, admin, operation)
            except band_lock.BandError as err:
                if err.code == 'needs_credentials':
                    self.close()
                else:
                    with suppress(band_lock.BandError):
                        self._check_radio_session(after_native=True)
                raise
            try:
                self._check_radio_session(after_native=True)
            except band_lock.BandError as err:
                if form is not None:
                    raise band_lock.BandError(err.code, 'Uložení pásem bylo ověřeno. Znovu se připojte ke čtečce.') from None
                raise
            self.band_info = band_lock.summary(state)
            if len(self.band_tickets) >= 16:
                self.band_tickets.pop(next(iter(self.band_tickets)))
            nonce = secrets.token_urlsafe(32)
            self.band_tickets[nonce] = (self.identity, time.monotonic() + 600, state)
            return {**state, 'nonce': nonce}

    def status(self):
        with self.lock:
            if self.session is None:
                try:
                    verified_unit()
                    return {'state': 'needs_credentials'}
                except (ConsoleError, Max6Error, OSError):
                    return {'state': 'unavailable', 'message': 'Připojte MAX6 k tomuto počítači a zkuste to znovu.'}
            try:
                return self._read_status()
            except Max6Error as err:
                if err.code not in SESSION_EXPIRED:
                    if err.code in ('100003', 'device_changed'):
                        self.close()
                        return {'state': 'needs_credentials', 'message': CHANGED}
                    return {'state': 'error', 'message': str(err)}
            # Start the entire read again so measurements from two sessions are never combined.
            try:
                self.session = renew_session(self.session, self.identity, self.user_password)
                return self._read_status()
            except (ConsoleError, Max6Error, OSError):
                self.close()
                return {'state': 'needs_credentials', 'message': CHANGED}

    def _read_status(self):
        signal = self.session.get('device/signal')
        extra = []
        for path in ('device/information', 'device/seccellinfo', 'device/nbrcellinfo'):
            try:
                extra.append(self.session.get(path))
            except Max6Error as err:
                if err.code != '100002':
                    raise
                extra.append(None)
        mode = value(extra[0], 'workmode', r'[\w /-]{1,24}')
        raw = value(signal, 'cell_id', r'(?:0x)?[0-9a-f]{1,16}')
        cell = int(raw, 16) if raw else 0
        lines = describe(signal, *extra)
        if self.band_info:
            lines.append(self.band_info)
        has_radio = 0 < cell < 2**36 or 'Připojené frekvence' in lines
        data = {'state': 'connected' if has_radio else 'disconnected', 'lines': lines}
        plmn = value(signal, 'plmn', r'\d{5,6}')
        if plmn:
            data['plmn'] = plmn
        if mode.upper() == 'NR-5GC' and 0 < cell < 2**36:
            data['nci'] = str(cell)
        return data


def setup_page(app, message='', *, embedded=False):
    action = SIGN_IN if embedded else SETUP
    try:
        nonce, factory = app.form()
    except (ConsoleError, Max6Error):
        form = f'<a href="{action}">Zkusit znovu</a>'
        if not message:
            message = 'Připojte MAX6 k tomuto počítači přes síťový kabel nebo její Wi-Fi.'
    else:
        consent = (f'<label><input type="checkbox" name="setup" value="1" required> Zprovoznit novou MAX6</label>'
                   f'<small>{escape(SETUP_NOTICE)}</small>') if factory else ''
        form = f"""<form method="post" action="{action}"><input type="hidden" name="nonce" value="{escape(nonce)}">
        <label for="password">Uživatelské heslo této MAX6</label>
        <input id="password" name="password" type="password" autocomplete="off" placeholder="U nové MAX6 ze štítku" maxlength="512" required>
        {consent}<button type="submit">Připojit</button></form>"""
    notice = f'<p role="alert">{escape(message)}</p>' if message else ''
    heading = '' if embedded else '<h1>Připojit MAX6</h1>'
    back = '' if embedded else f'<p><a href="{MAP}">Zpět na mapu</a></p>'
    mode = 'embedded' if embedded else 'page'
    return f"""<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Připojit MAX6 · BTSmapa</title><style>*{{box-sizing:border-box}}body{{margin:0;font:1rem/1.4 system-ui,sans-serif;color:#142b2a}}
    .page{{background:#f2f7f4;padding:1rem}}.page main{{background:white;max-width:30rem;margin:4vh auto;padding:1.25rem;border:1px solid #cbd9d2;border-radius:.85rem}}
    .embedded{{font-size:.93rem;background:transparent}}main{{display:flow-root}}h1{{font-size:1.45rem;margin:0 0 1rem}}form{{display:grid;gap:.45rem}}
    input[type=password],button{{width:100%;padding:.6rem;font:inherit;border:1px solid #657c71;border-radius:.4rem}}
    input[type=password]{{font-size:16px}}button{{background:#116454;color:white;cursor:pointer}}button:disabled{{opacity:.7}}
    a{{color:#125e50}}p[role=alert]{{color:#8a3022;margin:0 0 .55rem}}small{{color:#42574d}}</style></head>
    <body class="{mode}"><main>{heading}{notice}{form}{back}</main></body></html>""".encode()


SIGNED_IN = ('<!doctype html><html lang="cs"><head><meta charset="utf-8">'
             '<meta name="bts-max6-signed-in" content="1"><title>MAX6 připojena</title></head>'
             '<body>Připojeno. Načítám údaje z MAX6.</body></html>').encode()


class Handler(BaseHTTPRequestHandler):
    timeout = 12

    def log_message(self, *args):
        pass

    def _host_ok(self):
        return self.headers.get_all('Host') == [f'127.0.0.1:{self.server.server_port}']

    def _same_origin(self):
        origin = f'http://127.0.0.1:{self.server.server_port}'
        origins = self.headers.get_all('Origin', [])
        return ((origins == [origin] or (not origins and self.command != 'POST'))
                and self.headers.get('Sec-Fetch-Site', 'none') in ('none', 'same-origin'))

    def _headers(self, status, kind, length, *, setup=False, embedded=False, location=None, probe=False):
        self.send_response(status)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(length))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Frame-Options', 'SAMEORIGIN' if embedded else 'DENY')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'same-origin')
        self.send_header('X-BTSmapa-MAX6', '1')
        if setup:
            ancestors = "'self'" if embedded else "'none'"
            self.send_header('Content-Security-Policy', f"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors {ancestors}; base-uri 'none'")
        if probe:
            self.send_header('Access-Control-Allow-Origin', PAGES_ORIGIN)
            self.send_header('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Private-Network')
            if self.command == 'OPTIONS':
                self.send_header('Access-Control-Allow-Methods', 'GET')
                if self.headers.get_all('Access-Control-Request-Private-Network') == ['true']:
                    self.send_header('Access-Control-Allow-Private-Network', 'true')
        if location:
            self.send_header('Location', location)
        self.end_headers()

    def _send(self, status, body=b'', kind='text/plain;charset=utf-8', **opts):
        self._headers(status, kind, len(body), **opts)
        if self.command != 'HEAD':
            with suppress(BrokenPipeError, ConnectionResetError):
                self.wfile.write(body)

    def do_HEAD(self):
        if self.path == BAND_API:
            return self._send(405)
        self.do_GET()

    def do_OPTIONS(self):
        if (not self._host_ok() or self.path != READY
                or self.headers.get_all('Origin') != [PAGES_ORIGIN]
                or self.headers.get_all('Access-Control-Request-Method') != ['GET']
                or self.headers.get('Access-Control-Request-Headers')):
            return self._send(403)
        return self._send(204, probe=True)

    def do_GET(self):
        if not self._host_ok():
            return self._send(403)
        path = self.path.partition('?')[0]
        if self.path == READY:
            public = self.headers.get_all('Origin') == [PAGES_ORIGIN]
            if not public and not self._same_origin():
                return self._send(403)
            return self._send(200, b'{"reader":"bts-max6","inlineLogin":true}', 'application/json', probe=public)
        if self.path == BAND_API:
            if not self._same_origin():
                return self._send(403)
            return self._bands_response()
        if path == '/api/max6/status':
            if not self._same_origin():
                return self._send(403)
            return self._send(200, json.dumps(self.server.app.status()).encode(), 'application/json')
        if self.path == SETUP:
            return self._send(200, setup_page(self.server.app), 'text/html;charset=utf-8', setup=True)
        if self.path == SIGN_IN:
            if not self._same_origin():
                return self._send(403)
            return self._send(200, setup_page(self.server.app, embedded=True), 'text/html;charset=utf-8', setup=True, embedded=True)
        if path in ('/', '/index.html'):
            page = (ROOT / 'index.html').read_text('utf-8').replace('<head>', '<head><meta name="bts-max6-local" content="1">', 1)
            return self._send(200, page.encode(), 'text/html;charset=utf-8')
        if not ASSET.fullmatch(path):
            return self._send(404)
        asset = ROOT / path[1:]
        if asset.resolve() != asset or not asset.is_file():
            return self._send(404)
        with asset.open('rb') as stream:
            self._headers(200, MIME[asset.suffix], asset.stat().st_size)
            if self.command != 'HEAD':
                with suppress(BrokenPipeError, ConnectionResetError):
                    shutil.copyfileobj(stream, self.wfile)

    def _bands_response(self, form=None):
        try:
            data = self.server.app.bands(form)
            code = 200
        except band_lock.BandError as err:
            code, data = err.status, {'code': err.code, 'message': str(err)}
        return self._send(code, json.dumps(data).encode(), 'application/json')

    def _post_bands(self):
        lengths = self.headers.get_all('Content-Length', [])
        valid = (len(self.headers.get_all('Content-Type', [])) == 1
                 and self.headers.get_content_type() == 'application/json'
                 and self.headers.get('Transfer-Encoding') is None and len(lengths) == 1
                 and re.fullmatch(r'[0-9]{1,5}', lengths[0]) and 0 < int(lengths[0]) <= 16384)
        if valid:
            try:
                form = band_lock.strict_json(self.rfile.read(int(lengths[0])).decode('utf-8'))
                if isinstance(form, dict):
                    return self._bands_response(form)
            except (ValueError, RecursionError):
                pass
        err = band_lock.BandError('invalid')
        return self._send(err.status, json.dumps({'code': err.code, 'message': str(err)}).encode(), 'application/json')

    def do_POST(self):
        if not self._host_ok() or not self._same_origin():
            return self._send(403)
        if self.path == BAND_API:
            return self._post_bands()
        if self.path not in (SETUP, SIGN_IN):
            return self._send(404)
        if (self.headers.get_content_type() != 'application/x-www-form-urlencoded'
                or self.headers.get('Transfer-Encoding') or len(self.headers.get_all('Content-Length', [])) != 1):
            return self._send(400)
        try:
            length = int(self.headers['Content-Length'])
            if not 0 < length <= 9600:
                return self._send(400)
            form = parse_qs(self.rfile.read(length).decode(), max_num_fields=4, keep_blank_values=True, strict_parsing=True, errors='strict')
            if not {'nonce', 'password'} <= form.keys() <= {'nonce', 'password', 'setup', 'bands'}:
                return self._send(400)
            if (any(len(v) != 1 for v in form.values()) or not 0 < len(form['password'][0]) <= 512
                    or any(form[k] != ['1'] for k in ('setup', 'bands') if k in form)):
                return self._send(400)
        except (ValueError, UnicodeError):
            return self._send(400)
        try:
            self.server.app.connect(form['nonce'][0], form['password'][0], 'setup' in form, True)
        except (Max6Error, ConsoleError) as err:
            embedded = self.path == SIGN_IN
            page = setup_page(self.server.app, str(err), embedded=embedded)
            return self._send(409 if getattr(err, 'code', None) == 'stale' else 422, page, 'text/html;charset=utf-8', setup=True, embedded=embedded)
        if self.path == SIGN_IN:
            return self._send(200, SIGNED_IN, 'text/html;charset=utf-8', setup=True, embedded=True)
        return self._send(303, location=MAP)


def main():
    app = LocalMax6()
    try:
        with ThreadingHTTPServer(BIND, Handler) as server:
            server.app = app
            print(f'Místní mapa MAX6: http://{BIND[0]}:{BIND[1]}{MAP}', flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        pass
    except OSError as err:
        raise SystemExit(f'Místní čtečku MAX6 nelze spustit: {err}') from None
    finally:
        app.close()


if __name__ == '__main__':
    main()
