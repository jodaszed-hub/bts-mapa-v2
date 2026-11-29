#!/usr/bin/env python3
"""Paired, encrypted mobile transport to the existing MAX6 loopback reader on a Linux Wi-Fi AP."""
import argparse
import base64
from contextlib import closing, suppress
from html.parser import HTMLParser
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import IPv4Address
import json
import os
from pathlib import Path
import re
import secrets
import socket
import sqlite3
import threading
import time
from urllib.parse import urlencode

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from bts_lan import LAN_NETWORKS, ip_data
from max6_band_lock import strict_json
from max6_pair import PAIR_PORT, load_or_create_key, make_pair_server

ORIGIN = 'https://jodaszed-hub.github.io'
READER = 'http://127.0.0.1:8766'
PORT = 8767
PATH = '/v1/rpc'
SIGN_IN = '/max6/sign-in'
BANDS = '/api/max6/band-lock'
REQUEST = b'bts-max6/1/request'
RESPONSE = b'bts-max6/1/response'
MAX_BODY = 32768
MAX_RESPONSE = 131072
NONCE = re.compile(r'[A-Za-z0-9_-]{43}')


def encode(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b'=').decode('ascii')


def decode(text, size=None):
    if not isinstance(text, str) or not re.fullmatch(r'[a-zA-Z0-9_-]+', text):
        raise ValueError
    raw = base64.urlsafe_b64decode(text + '=' * (-len(text) % 4))
    if (size is not None and len(raw) != size) or encode(raw) != text:
        raise ValueError
    return raw


def exact(obj, *keys):
    return isinstance(obj, dict) and set(obj) == set(keys)


def json_bytes(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode()


class ReplayWindow:
    """Persist reservations before dispatch; a restart cannot replay a recent write."""
    def __init__(self, database):
        self.db = sqlite3.connect(database, check_same_thread=False)
        self.lock = threading.Lock()
        with self.db:
            self.db.execute('CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)')

    def reserve(self, ident, now):
        with self.lock, self.db:
            self.db.execute('DELETE FROM seen WHERE expires < ?', (now,))
            if self.db.execute('SELECT count(*) FROM seen').fetchone()[0] >= 4096:
                return False
            try:
                self.db.execute('INSERT INTO seen VALUES (?, ?)', (ident, now + 181))
            except sqlite3.IntegrityError:
                return False
            return True


class Form(HTMLParser):
    def __init__(self, body):
        super().__init__()
        self.nonce = None
        self.factory = self.signed_in = self.alert = False
        self.message = ''
        self.feed(body.decode('utf-8'))
        self.close()

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'meta' and attrs.get('name') == 'bts-max6-signed-in' and attrs.get('content') == '1':
            self.signed_in = True
        if tag == 'input':
            if attrs.get('name') == 'nonce':
                self.nonce = attrs.get('value')
            if attrs.get('name') == 'setup' and attrs.get('type') == 'checkbox':
                self.factory = True
        if tag == 'p':
            self.alert = attrs.get('role') == 'alert'

    def handle_endtag(self, tag):
        if tag == 'p':
            self.alert = False

    def handle_data(self, data):
        if self.alert:
            self.message = (self.message + data)[:500]


def upstream(method, path, body=None, kind=None):
    headers = {'Host': '127.0.0.1:8766', 'Origin': READER}
    if kind:
        headers['Content-Type'] = kind
    with closing(HTTPConnection('127.0.0.1', 8766, timeout=140)) as connection:
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        if response.getheader('X-BTSmapa-MAX6') != '1':
            raise ValueError
        data = response.read(MAX_RESPONSE + 1)
        if len(data) > MAX_RESPONSE:
            raise ValueError
        return response.status, response.headers.get_content_type(), data


def dispatch(op, args):
    invalid = 400, {'message': 'Neplatný požadavek pro MAX6.'}
    if op in ('status', 'bands', 'login-form') and not exact(args):
        return invalid
    if op == 'login':
        if (not exact(args, 'nonce', 'password', 'setup') or type(args['setup']) is not bool
                or not isinstance(args['nonce'], str) or not NONCE.fullmatch(args['nonce'])
                or not isinstance(args['password'], str) or not 1 <= len(args['password']) <= 512):
            return invalid
        fields = {'nonce': args['nonce'], 'password': args['password']}
        if args['setup']:
            fields['setup'] = '1'
        reply = upstream('POST', SIGN_IN, urlencode(fields), 'application/x-www-form-urlencoded')
    elif op == 'login-form':
        reply = upstream('GET', SIGN_IN)
    elif op == 'status':
        reply = upstream('GET', '/api/max6/status')
    elif op == 'bands':
        reply = upstream('GET', BANDS)
    elif op == 'apply':
        if (not exact(args, 'nonce', 'radio', 'mode', 'bands')
                or not isinstance(args['nonce'], str) or not NONCE.fullmatch(args['nonce'])
                or args['radio'] not in ('lte', 'nr') or args['mode'] not in ('auto', 'band')
                or not isinstance(args['bands'], list) or len(args['bands']) > 256
                or any(type(n) is not int or not 1 <= n <= 1024 for n in args['bands'])
                or len(set(args['bands'])) != len(args['bands'])
                or bool(args['bands']) != (args['mode'] == 'band')):
            return invalid
        reply = upstream('POST', BANDS, json_bytes(args), 'application/json')
    else:
        return invalid

    status, kind, data = reply
    if op in ('login', 'login-form'):
        if kind != 'text/html':
            raise ValueError
        parsed = Form(data)
        if op == 'login' and status == 200 and parsed.signed_in:
            return 200, {'state': 'connected'}
        if op == 'login-form' and status == 200 and parsed.nonce and NONCE.fullmatch(parsed.nonce):
            return 200, {'nonce': parsed.nonce, 'factory': parsed.factory}
        return status if 400 <= status <= 599 else 503, {'message': parsed.message or 'Přihlášení MAX6 se nepodařilo načíst.'}
    if kind != 'application/json' or not (status == 200 or 400 <= status <= 599):
        raise ValueError
    obj = strict_json(data.decode('utf-8'))
    if not isinstance(obj, dict):
        raise ValueError
    return status, obj


class Mobile:
    def __init__(self, key, replay, on_first_status=None):
        def aes(context):
            material = HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=context).derive(key)
            return AESGCM(material)
        self.requests = aes(REQUEST)
        self.responses = aes(RESPONSE)
        self.replay = replay
        self.busy = threading.Lock()
        self.on_first_status = on_first_status

    def handle(self, body):
        envelope = strict_json(body.decode('utf-8'))
        if not exact(envelope, 'iv', 'data'):
            raise ValueError
        payload = self.requests.decrypt(decode(envelope['iv'], 12), decode(envelope['data']), REQUEST)
        msg = strict_json(payload.decode('utf-8'))
        if not exact(msg, 'id', 't', 'op', 'args'):
            raise ValueError
        ident = msg['id']
        decode(ident, 16)
        now = int(time.time())
        if type(msg['t']) is not int or abs(now - msg['t']) > 90 or not self.replay.reserve(ident, now):
            raise ValueError
        if not self.busy.acquire(timeout=0 if msg['op'] == 'status' else 3):
            status, data = 429, {'message': 'Čtečka pracuje. Počkejte na dokončení aktuálního požadavku.'}
        else:
            try:
                status, data = dispatch(msg['op'], msg['args'])
                if msg['op'] == 'status' and status == 200 and self.on_first_status:
                    self.on_first_status()
                    self.on_first_status = None
            except (ValueError, RecursionError, HTTPException, OSError):
                status, data = 503, {'message': 'Čtečka MAX6 neodpověděla. Zkontrolujte aktuální stav.'}
            finally:
                self.busy.release()
        iv = secrets.token_bytes(12)
        sealed = self.responses.encrypt(iv, json_bytes({'status': status, 'data': data}),
                                        RESPONSE + b'/' + ident.encode('ascii'))
        return json_bytes({'iv': encode(iv), 'data': encode(sealed)})


class Handler(BaseHTTPRequestHandler):
    timeout = 8

    def log_message(self, *args):
        pass

    def allowed(self):
        return (self.path == PATH and self.headers.get_all('Host') == [self.server.authority]
                and self.headers.get_all('Origin') == [ORIGIN])

    def reply(self, status, body=b'', *, cors=False, preflight=False):
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        if cors:
            self.send_header('Access-Control-Allow-Origin', ORIGIN)
            self.send_header('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network')
        if preflight:
            self.send_header('Access-Control-Allow-Methods', 'POST')
            self.send_header('Access-Control-Allow-Headers', 'Content-Type')
            if self.headers.get_all('Access-Control-Request-Private-Network') == ['true']:
                self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.end_headers()
        with suppress(BrokenPipeError, ConnectionResetError):
            self.wfile.write(body)

    def do_OPTIONS(self):
        headers = self.headers.get_all('Access-Control-Request-Headers', [])
        if (not self.allowed() or self.headers.get_all('Access-Control-Request-Method') != ['POST']
                or len(headers) > 1 or (headers and headers[0].strip().lower() != 'content-type')):
            return self.reply(403)
        self.reply(204, cors=True, preflight=True)

    def do_POST(self):
        if not self.allowed():
            return self.reply(403)
        lengths = self.headers.get_all('Content-Length', [])
        if (len(lengths) != 1 or not re.fullmatch(r'[0-9]{1,5}', lengths[0])
                or not 0 < int(lengths[0]) <= MAX_BODY or self.headers.get('Transfer-Encoding') is not None
                or len(self.headers.get_all('Content-Type', [])) != 1
                or self.headers.get_content_type() != 'application/json'):
            return self.reply(400, cors=True)
        try:
            body = self.rfile.read(int(lengths[0]))
            if len(body) != int(lengths[0]):
                raise ValueError
            result = self.server.app.handle(body)
        except (ValueError, TypeError, InvalidTag, RecursionError):
            return self.reply(403, cors=True)
        except (OSError, sqlite3.Error):
            return self.reply(503, cors=True)
        self.reply(200, result, cors=True)


class HotspotServer(ThreadingHTTPServer):
    def __init__(self, address, interface, app):
        self.interface = interface
        self.authority = f'{address}:{PORT}'
        self.app = app
        self.slots = threading.BoundedSemaphore(16)
        super().__init__((address, PORT), Handler)

    def server_bind(self):
        self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, self.interface.encode('ascii') + b'\0')
        super().server_bind()

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


def check_interface(interface, address):
    if not re.fullmatch(r'[a-zA-Z0-9_.-]{1,15}', interface) or not (Path('/sys/class/net') / interface / 'wireless').is_dir():
        raise ValueError('Zadejte rozhraní Wi-Fi hotspotu.')
    ip = IPv4Address(address)
    if not any(ip in network for network in LAN_NETWORKS):
        raise ValueError('Je potřeba privátní IPv4 adresa Wi-Fi hotspotu.')
    rows = ip_data('-4', 'addr', 'show', 'dev', interface)
    if not any(item.get('local') == address for row in rows for item in row.get('addr_info', [])):
        raise ValueError('Vybraná adresa není přiřazena Wi-Fi hotspotu.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--interface', required=True)
    parser.add_argument('--address', required=True)
    runtime = Path(os.environ.get('XDG_RUNTIME_DIR') or f'/run/user/{os.getuid()}')
    parser.add_argument('--key-file', type=Path, default=runtime / 'btsmapa-max6-phone/pair.key')
    args = parser.parse_args()
    check_interface(args.interface, args.address)
    key = load_or_create_key(args.key_file)
    replay = ReplayWindow(args.key_file.with_name('max6-replay.sqlite3'))
    try:
        app = Mobile(key, replay, lambda: print('Telefon načetl stav MAX6.', flush=True))
        with (HotspotServer(args.address, args.interface, app) as server,
              make_pair_server(args.address, key) as pairing):
            thread = threading.Thread(target=pairing.serve_forever)
            thread.start()
            try:
                print(f'Párování telefonu otevřete na tomto PC na http://127.0.0.1:{PAIR_PORT}/', flush=True)
                server.serve_forever()
            finally:
                pairing.shutdown()
                thread.join()
    finally:
        replay.db.close()


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        pass
    except (OSError, RuntimeError, ValueError, sqlite3.Error) as err:
        raise SystemExit(str(err)) from None
