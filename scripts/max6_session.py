"""Local session for the O₂ H362-383 web management API.

The login flow is the normal password challenge described by huawei-lte-api:
https://github.com/Salamek/huawei-lte-api/blob/master/huawei_lte_api/api/User.py
"""

from collections import deque
from contextlib import suppress
from hashlib import pbkdf2_hmac, sha256
from hmac import compare_digest, digest
from html.parser import HTMLParser
from http.client import HTTPConnection, HTTPException
from http.cookies import CookieError, SimpleCookie
from ipaddress import IPv4Address
import re
import secrets
import socket
import subprocess
from xml.etree import ElementTree as ET

from bts_lan import LAN_NETWORKS, peer_mac


class Max6Error(Exception):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


SESSION_EXPIRED = frozenset(('125002', '125003'))


class _PageTokens(HTMLParser):
    def __init__(self):
        super().__init__()
        self.tokens = []

    def handle_starttag(self, tag, attrs):
        if tag == 'meta':
            meta = dict(attrs)
            if meta.get('name') == 'csrf_token' and meta.get('content'):
                self.tokens.append(meta['content'])


def _response(raw):
    if b'<!DOCTYPE' in raw.upper():
        raise Max6Error('Neočekávaný formát odpovědi antény.')
    try:
        root = ET.fromstring(raw)
    except ET.ParseError:
        raise Max6Error('Neočekávaný formát odpovědi antény.') from None
    if root.tag == 'error':
        code = root.findtext('code', '')
        if not re.fullmatch(r'[0-9]{1,8}', code):
            raise Max6Error('Anténa požadavek odmítla.')
        reasons = {
            '100002': 'Firmware tuto funkci nepodporuje.',
            '100003': 'Anténa vyžaduje přihlášení.',
            '108002': 'Anténa odmítla heslo.',
            '108003': 'Správa antény je otevřená v jiné relaci.',
            '108006': 'Anténa odmítla přihlášení.',
            '108007': 'Anténa dočasně blokuje další pokusy o přihlášení.',
            '115002': 'Anténa vyžaduje nastavení přihlašovacího hesla ve své správě.',
            '125002': 'Relace správy antény už neplatí.',
            '125003': 'Ověřovací token relace správy antény už neplatí.',
        }
        raise Max6Error(f"{reasons.get(code, 'Anténa požadavek odmítla.')} (kód {code})", code)
    if root.tag != 'response':
        raise Max6Error('Neočekávaný formát odpovědi antény.')
    return root


def _proof(password, nonce, challenge):
    salt = challenge.findtext('salt', '')
    count = challenge.findtext('iterations', '')
    server = challenge.findtext('servernonce', '')
    if not (re.fullmatch(r'(?:[0-9a-fA-F]{2}){8,128}', salt)
            and re.fullmatch(r'[0-9]{1,7}', count) and 1 <= int(count) <= 1_000_000
            and server.startswith(nonce) and re.fullmatch(r'[A-Za-z0-9+/=_-]{65,512}', server)):
        raise Max6Error('Anténa neposkytla podporovanou ověřovací výzvu.')
    salted = pbkdf2_hmac('sha256', password.encode(), bytes.fromhex(salt), int(count))
    message = ','.join((nonce, server, server)).encode('ascii')
    # This firmware's management protocol reverses the usual SCRAM HMAC arguments.
    client_key = digest(b'Client Key', salted, 'sha256')
    signature = digest(message, sha256(client_key).digest(), 'sha256')
    proof = bytes(a ^ b for a, b in zip(client_key, signature))
    server_key = digest(b'Server Key', salted, 'sha256')
    return {'clientproof': proof.hex(), 'finalnonce': server}, digest(message, server_key, 'sha256').hex()


class Max6Session:
    radio_paths = frozenset(('device/signal', 'device/seccellinfo', 'device/nbrcellinfo',
                             'net/current-plmn', 'device/information'))

    def __init__(self, interface, address='192.168.0.1'):
        try:
            ip = IPv4Address(address)
        except ValueError:
            raise Max6Error('Neplatná IPv4 adresa antény.') from None
        if not any(ip in network for network in LAN_NETWORKS):
            raise Max6Error('Adresa antény musí být v místní síti.')
        if not isinstance(interface, str) or not re.fullmatch(r'[\w.-]{1,15}', interface, re.ASCII):
            raise Max6Error('Neplatný název síťového rozhraní.')
        self.interface = interface
        self.address = str(ip)
        self._cookie = SimpleCookie()
        self._tokens = deque()
        self._identified = False
        self._authenticated = False
        self.factory_default = None
        self.pinned_mac = None

    def current_peer(self):
        try:
            return peer_mac({'address': self.address, 'interface': self.interface})
        except (OSError, ValueError, subprocess.SubprocessError):
            return None

    def check_peer(self):
        if self.pinned_mac is not None and self.current_peer() != self.pinned_mac:
            raise Max6Error('Anténa se odpojila nebo vyměnila.', 'device_changed')

    def _request(self, path, fields=None):
        headers = {'Accept': '*/*', 'Referer': f'http://{self.address}/'}
        if self._cookie:
            headers['Cookie'] = '; '.join(item.OutputString(attrs=[]) for item in self._cookie.values())
        body = None
        if fields is not None:
            if not self._tokens:
                raise Max6Error('Anténa neposkytla ověřovací token pro správu.')
            token = self._tokens.popleft() if len(self._tokens) > 1 else self._tokens[0]
            headers.update({'__RequestVerificationToken': token, 'Content-Type': 'application/xml',
                            'Origin': f'http://{self.address}'})
            root = ET.Element('request')
            for key, value in fields.items():
                ET.SubElement(root, key).text = value
            body = ET.tostring(root, encoding='utf-8', xml_declaration=True)
        http = HTTPConnection(self.address, timeout=3)
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                sock.settimeout(3)
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, self.interface.encode() + b'\0')
                sock.connect((self.address, 80))
                http.sock = sock
                self.check_peer()
                http.request('POST' if body is not None else 'GET', path, body=body, headers=headers)
                response = http.getresponse()
                if response.status != 200:
                    raise Max6Error(f'Správa antény odpověděla stavem HTTP {response.status}.')
                data = response.read(262145)
                if len(data) > 262144:
                    raise Max6Error('Odpověď antény je příliš velká.')
                for cookie in response.headers.get_all('Set-Cookie', []):
                    self._cookie.load(cookie)
                tokens = [response.getheader(key) for key in
                          ('__RequestVerificationTokenone', '__RequestVerificationTokentwo', '__RequestVerificationToken')]
                if any(tokens):
                    self._tokens = deque(token for token in tokens if token)
                return data
        except (OSError, ValueError, HTTPException, CookieError):
            raise Max6Error('Nelze komunikovat s anténou přes vybrané síťové rozhraní.') from None
        finally:
            http.close()

    def identify(self):
        self._identified = False
        self.factory_default = None
        raw = self._request('/api/device/basic_information')
        try:
            info = _response(raw)
        except Max6Error:
            return False
        model_matches = info.findtext('devicename', '').strip().upper() == 'H362-383'
        self._identified = model_matches or info.findtext('spreadname_en', '').strip().casefold() == '5g cpe max 6'
        if model_matches:
            self.factory_default = {'0': False, '1': True}.get(info.findtext('restore_default_status'))
        return self._identified

    def login(self, password):
        if not self._identified:
            raise Max6Error('Nejdříve ověř model připojené antény.')
        if not password:
            raise Max6Error('Zadej uživatelské heslo této MAX6.')
        if self._authenticated:
            return
        page = _PageTokens()
        page.feed(self._request('/').decode('utf-8', errors='replace'))
        if page.tokens:
            self._tokens = deque(page.tokens)
        if not self._tokens:
            token = _response(self._request('/api/webserver/token')).findtext('token')
            if token:
                self._tokens.append(token)
        nonce = secrets.token_hex(32)
        challenge = _response(self._request('/api/user/challenge_login', {
            'username': 'admin', 'firstnonce': nonce, 'mode': '1',
        }))
        fields, expected = _proof(password, nonce, challenge)
        reply = _response(self._request('/api/user/authentication_login', fields))
        signature = reply.findtext('serversignature', '').lower()
        if not re.fullmatch(r'[a-f0-9]{64}', signature) or not compare_digest(signature, expected):
            raise Max6Error('Nepodařilo se ověřit odpověď přihlášené antény.')
        self._authenticated = True

    def get(self, path):
        if path not in self.radio_paths:
            raise Max6Error('Neznámý požadavek pro čtečku MAX6.')
        if not self._authenticated:
            raise Max6Error('Čtečka vyžaduje přihlášení.')
        return _response(self._request('/api/' + path))

    def close(self):
        if self._authenticated:
            with suppress(Max6Error):
                self._request('/api/user/logout', {'Logout': '1'})
        self._authenticated = self._identified = False
        self.factory_default = None
        self._tokens.clear()
        self._cookie.clear()
