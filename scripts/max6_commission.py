"""Access the MAX6 native web interface through the selected Linux network card."""

from contextlib import contextmanager
from ipaddress import IPv4Address
import json
from pathlib import Path
import select
import socket
import socketserver
import subprocess
import threading

from max6_session import Max6Error


class _WizardProxy(socketserver.StreamRequestHandler):
    # Avoid read-ahead into the bytes Chrome sends after the SOCKS handshake.
    rbufsize = 0
    timeout = 5

    def _read(self, size):
        data = bytearray()
        while len(data) < size:
            chunk = self.rfile.read(size - len(data))
            if not chunk:
                raise EOFError
            data.extend(chunk)
        return bytes(data)

    def handle(self):
        try:
            version, count = self._read(2)
            if version != 5 or 0 not in self._read(count):
                return
            self.wfile.write(b'\x05\x00')
            version, command, reserved, kind = self._read(4)
            if (version, command, reserved) != (5, 1, 0):
                return
            if kind == 1:
                address = str(IPv4Address(self._read(4)))
            elif kind == 3:
                address = self._read(self._read(1)[0]).decode('ascii')
            else:
                return
            port = int.from_bytes(self._read(2), 'big')
            if address != self.server.antenna_address or port != 80:
                self.wfile.write(b'\x05\x02\x00\x01' + bytes(6))
                return
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as upstream:
                upstream.settimeout(5)
                upstream.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, self.server.interface.encode() + b'\0')
                upstream.connect((address, port))
                self.server.check_peer()
                self.wfile.write(b'\x05\x00\x00\x01' + bytes(6))
                while not self.server.stopping.is_set():
                    readable, _, _ = select.select([self.connection, upstream], [], [], 0.3)
                    for source in readable:
                        data = source.recv(65536)
                        if not data:
                            return
                        destination = upstream if source is self.connection else self.connection
                        destination.sendall(data)
        except (EOFError, OSError, ValueError, Max6Error):
            return


@contextmanager
def _proxy_for(session):
    with socketserver.ThreadingTCPServer(('127.0.0.1', 0), _WizardProxy) as server:
        server.interface = session.interface
        server.antenna_address = session.address
        server.check_peer = session.check_peer
        server.stopping = threading.Event()
        thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.1})
        thread.start()
        try:
            yield f'socks5://127.0.0.1:{server.server_address[1]}'
        finally:
            server.stopping.set()
            server.shutdown()
            thread.join()


def _run_browser(session, script_name, credentials, *, capture=False):
    script = Path(__file__).with_name(script_name)
    dependency_message = ('Pro místní správu je potřeba Node.js a Google Chrome nebo Chromium. '
                          f'Knihovnu nainstalujte příkazem npm ci v adresáři {script.parent}.')
    with _proxy_for(session) as proxy:
        payload = json.dumps({'address': session.address, 'proxy': proxy, **credentials}, ensure_ascii=False)
        try:
            result = subprocess.run(['node', str(script)], input=payload + '\n', encoding='utf-8',
                                    stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL, timeout=90)
        except FileNotFoundError:
            raise Max6Error(dependency_message, 'dependencies') from None
        except subprocess.TimeoutExpired:
            raise Max6Error('Správa MAX6 včas neodpověděla. Zkontrolujte stav antény.') from None
    if result.returncode == 2:
        raise Max6Error(dependency_message, 'dependencies')
    if result.returncode == 3:
        raise Max6Error('MAX6 odmítla uživatelské heslo.', 'user_rejected')
    return result


def commission(session, password):
    if session.factory_default is not True:
        raise Max6Error('První nastavení vyžaduje ověřenou MAX6 v továrním stavu.')
    result = _run_browser(session, 'max6_wizard.cjs', {'password': password})
    if result.returncode == 4:
        raise Max6Error('Tento průvodce vyžaduje ruční dokončení ve správě MAX6.')
    if result.returncode:
        raise Max6Error('První nastavení se nepodařilo ověřit. Zkontrolujte správu MAX6.')


BAND_MODES = {'none': 'bez uzamčení', 'band': 'podle pásma', 'frequency': 'podle frekvence',
              'cell': 'podle buňky', 'unknown': 'režim se nepodařilo přečíst'}


def admin_band_modes(session, password, admin_password):
    result = _run_browser(session, 'max6_admin.cjs', {'password': password, 'adminPassword': admin_password},
                          capture=True)
    if result.returncode == 6:
        raise Max6Error('MAX6 odmítla administrátorské heslo.', 'admin_rejected')
    if result.returncode:
        raise Max6Error('Rozšířená správa MAX6 nepotvrdila přístup k výběru pásem.')
    try:
        modes = json.loads(result.stdout)
    except (ValueError, TypeError):
        modes = None
    if (not isinstance(modes, dict) or set(modes) != {'lte', 'nr'}
            or not all(isinstance(mode, str) and mode in BAND_MODES for mode in modes.values())):
        raise Max6Error('Neočekávaný výsledek čtení nastavení pásem.')
    return modes
