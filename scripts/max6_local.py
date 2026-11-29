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

from max6_admin_store import Max6AdminStore
from max6_commission import BAND_MODES, admin_band_modes, commission
from max6_console import ConsoleError, SETUP_NOTICE, describe, find_antenna, value
from max6_session import Max6Error

BIND = ('127.0.0.1', 8766)
MAP = '/?max6=1'
SETUP = '/max6/setup'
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


class LocalMax6:
    def __init__(self):
        self.lock = threading.RLock()
        self.tickets = {}
        self.session = None
        self.band_info = ''
        self.store = Max6AdminStore()

    def close(self):
        with self.lock:
            if self.session is not None:
                self.session.close()
            self.session = None
            self.band_info = ''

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
            band_info = ''
            if bands:
                admin = self.store.get()
                if admin:
                    modes = admin_band_modes(unit, password, admin)
                    band_info = f"Uzamčení při připojení · 4G {BAND_MODES[modes['lte']]} · 5G {BAND_MODES[modes['nr']]}"
                else:
                    band_info = 'Klíčenka neposkytla admin heslo. Pro uložení použijte v místní čtečce --ulozit-admin.'
            unit.login(password)
            self.session = unit
            self.band_info = band_info
            self.tickets.clear()

    def status(self):
        with self.lock:
            if self.session is None:
                try:
                    verified_unit()
                    return {'state': 'needs_credentials'}
                except (ConsoleError, Max6Error, OSError):
                    return {'state': 'unavailable', 'message': 'Připojte MAX6 k tomuto počítači a zkuste to znovu.'}
            try:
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
            except Max6Error as err:
                if err.code in ('100003', 'device_changed'):
                    self.close()
                    return {'state': 'needs_credentials', 'message': CHANGED}
                return {'state': 'error', 'message': str(err)}


def setup_page(app, message=''):
    try:
        nonce, factory = app.form()
    except (ConsoleError, Max6Error):
        form = '<a href="/max6/setup">Zkusit znovu</a>'
        if not message:
            message = 'Připojte MAX6 k tomuto počítači přes síťový kabel nebo její Wi-Fi.'
    else:
        consent = (f'<label><input type="checkbox" name="setup" value="1" required> Zprovoznit novou MAX6</label>'
                   f'<small>{escape(SETUP_NOTICE)}</small>') if factory else ''
        form = f"""<form method="post" action="/max6/setup"><input type="hidden" name="nonce" value="{escape(nonce)}">
        <label for="password">Uživatelské heslo této MAX6</label><input id="password" name="password" type="password" autocomplete="off" maxlength="512" required>
        <small>U nové antény zadejte heslo ze štítku.</small>{consent}
        <label><input type="checkbox" name="bands" value="1"> Načíst také nastavení pásem s admin heslem z klíčenky</label>
        <button type="submit">Připojit MAX6</button></form>"""
    notice = f'<p role="status">{escape(message)}</p>' if message else ''
    return f"""<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Připojit MAX6 · BTSmapa</title><style>*{{box-sizing:border-box}}body{{font:1rem/1.5 system-ui,sans-serif;color:#142b2a;background:#f2f7f4}}
    main{{background:white;max-width:30rem;margin:5vh auto;padding:1.5rem;border:1px solid #cbd9d2;border-radius:.85rem}}
    h1{{font-size:1.45rem;margin:0 0 1rem}}form{{display:grid;gap:.65rem}}input[type=password],button{{padding:.65rem;font:inherit;border:1px solid #657c71;border-radius:.4rem}}
    button{{background:#116454;color:#fff;cursor:pointer}}a{{display:inline-block;margin-top:.85rem;color:#125e50}}small{{color:#42574d}}</style></head>
    <body><main><h1>Připojit MAX6</h1>{notice}{form}<p><a href="{MAP}">Zpět na mapu</a></p></main></body></html>""".encode()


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

    def _headers(self, status, kind, length, *, setup=False, location=None):
        self.send_response(status)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(length))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'same-origin')
        self.send_header('X-BTSmapa-MAX6', '1')
        if setup:
            self.send_header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
        if location:
            self.send_header('Location', location)
        self.end_headers()

    def _send(self, status, body=b'', kind='text/plain;charset=utf-8', **opts):
        self._headers(status, kind, len(body), **opts)
        if self.command != 'HEAD':
            with suppress(BrokenPipeError, ConnectionResetError):
                self.wfile.write(body)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        if not self._host_ok():
            return self._send(403)
        path = self.path.partition('?')[0]
        if path == '/api/max6/status':
            if not self._same_origin():
                return self._send(403)
            return self._send(200, json.dumps(self.server.app.status()).encode(), 'application/json')
        if self.path == SETUP:
            return self._send(200, setup_page(self.server.app), 'text/html;charset=utf-8', setup=True)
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

    def do_POST(self):
        if not self._host_ok() or not self._same_origin():
            return self._send(403)
        if self.path != SETUP:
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
            self.server.app.connect(form['nonce'][0], form['password'][0], 'setup' in form, 'bands' in form)
        except (Max6Error, ConsoleError) as err:
            page = setup_page(self.server.app, str(err))
            return self._send(409 if getattr(err, 'code', None) == 'stale' else 422, page, 'text/html;charset=utf-8', setup=True)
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
