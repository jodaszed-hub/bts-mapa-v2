#!/usr/bin/env python3
"""Display the MAX6 hotspot pairing QR on the local computer."""

import argparse
import base64
import ctypes
import ctypes.util
import ipaddress
import os
from pathlib import Path
import secrets
import stat
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


LAN_NETWORKS = tuple(map(ipaddress.IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))
PAIR_PORT = 8768
PAIR_PAGE = "https://jodaszed-hub.github.io/bts-mapa-v2/?max6=1#max6pair="


def hotspot_address(value):
    address = ipaddress.IPv4Address(value)
    if not any(address in network for network in LAN_NETWORKS):
        raise ValueError("Pro hotspot zadejte místní IPv4 adresu počítače.")
    return str(address)


def load_or_create_key(path):
    """Publish a complete private file once, including on simultaneous starts."""
    path = Path(path)
    path.parent.mkdir(mode=0o700, exist_ok=True)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        parent = os.fstat(directory)
        if parent.st_uid != os.getuid() or parent.st_mode & 0o077:
            raise ValueError("Adresář párování musí být soukromý (0700).")
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        try:
            key_fd = os.open(path.name, flags, dir_fd=directory)
        except FileNotFoundError:
            temporary = ".pair-" + secrets.token_hex(16)
            temp_fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
            try:
                with os.fdopen(temp_fd, "wb") as output:
                    output.write(secrets.token_bytes(32))
                try:
                    os.link(temporary, path.name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
                except FileExistsError:
                    pass
            finally:
                os.unlink(temporary, dir_fd=directory)
            key_fd = os.open(path.name, flags, dir_fd=directory)
        with os.fdopen(key_fd, "rb") as source:
            info = os.fstat(source.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size != 32):
                raise ValueError("Párovací soubor musí být vlastní soubor o 32 bajtech s právy 0600.")
            key = source.read(33)
            if len(key) != 32:
                raise ValueError("Nepodařilo se přečíst párovací soubor.")
            return key
    finally:
        os.close(directory)


def pairing_link(address, key):
    if len(key) != 32:
        raise ValueError("Neplatný párovací klíč.")
    encoded = base64.urlsafe_b64encode(key).rstrip(b"=").decode("ascii")
    return f"{PAIR_PAGE}{hotspot_address(address)}~{encoded}"


class _QrCode(ctypes.Structure):
    _fields_ = [("version", ctypes.c_int), ("width", ctypes.c_int), ("data", ctypes.POINTER(ctypes.c_ubyte))]


def qr_matrix(text):
    library = ctypes.util.find_library("qrencode")
    if not library:
        raise RuntimeError("Pro zobrazení QR kódu nainstalujte systémovou knihovnu libqrencode.")
    encoder = ctypes.CDLL(library)
    encoder.QRcode_encodeData.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_int]
    encoder.QRcode_encodeData.restype = ctypes.POINTER(_QrCode)
    encoder.QRcode_free.argtypes = [ctypes.POINTER(_QrCode)]
    encoder.QRcode_free.restype = None
    payload = text.encode("ascii")
    # libqrencode chooses the version. Error correction M is suitable for screen scanning.
    result = encoder.QRcode_encodeData(len(payload), payload, 0, 1)
    if not result:
        raise RuntimeError("Párovací QR kód se nepodařilo připravit.")
    try:
        width = result.contents.width
        if not 21 <= width <= 177 or not result.contents.data:
            raise RuntimeError("Nepodařilo se vytvořit platný QR kód.")
        cells = ctypes.string_at(result.contents.data, width * width)
        return [cells[i:i + width] for i in range(0, len(cells), width)]
    finally:
        encoder.QRcode_free(result)


def qr_svg(link):
    matrix = qr_matrix(link)
    size = len(matrix) + 8
    path = "".join(f"M{x + 4} {y + 4}h1v1h-1z" for y, row in enumerate(matrix)
                   for x, cell in enumerate(row) if cell & 1)
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {size} {size}" shape-rendering="crispEdges">'
           f'<rect width="{size}" height="{size}" fill="white"/><path d="{path}" fill="black"/></svg>')
    return svg.encode("ascii")


def pairing_page():
    return """<!doctype html><html lang="cs"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Propojit telefon s MAX6</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f4f7f5;color:#19342d;font:1rem/1.5 system-ui,sans-serif}
main{margin:2rem auto;padding:1.25rem;max-width:29rem;background:white;border:1px solid #cbd9d2;border-radius:.8rem}
h1{margin:0;font-size:1.5rem}p{margin:.65rem 0}img{display:block;width:min(100%,340px);margin:auto}
</style></head><body><main><h1>Propojit telefon s MAX6</h1>
<p>Připojte telefon k Wi-Fi tohoto počítače. Fotoaparátem naskenujte QR kód a otevřete mapu v Chromu.
Povolte jí přístup k místní síti.</p>
<img alt="Párovací QR kód pro váš telefon" src="/qr.svg">
<p>Kód umožňuje číst údaje a měnit povolená pásma MAX6. Použijte ho jen pro svůj telefon.</p>
</main></body></html>""".encode("utf-8")


class PairHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        own_host = f"127.0.0.1:{self.server.server_port}"
        if self.headers.get_all("Host", []) != [own_host] or self.headers.get("Origin") is not None:
            return self.respond(403)
        if self.path == "/qr.svg":
            if (self.headers.get("Sec-Fetch-Site") != "same-origin" or self.headers.get("Sec-Fetch-Dest") != "image"
                    or self.headers.get("Sec-Fetch-Mode") != "no-cors"):
                return self.respond(403)
            return self.respond(200, self.server.pair_svg, "image/svg+xml")
        if (self.headers.get("Sec-Fetch-Mode") != "navigate"
                or self.headers.get("Sec-Fetch-Dest") != "document"
                or self.headers.get("Sec-Fetch-Site") not in ("none", "same-origin", "same-site")):
            return self.respond(403)
        if self.path != "/":
            return self.respond(404)
        self.respond(200, self.server.pair_page)

    def respond(self, status, body=b"", content_type="text/html; charset=utf-8"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Content-Security-Policy", "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; "
                         "frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.end_headers()
        if body:
            self.wfile.write(body)


def make_pair_server(address, key):
    svg = qr_svg(pairing_link(address, key))
    server = ThreadingHTTPServer(("127.0.0.1", PAIR_PORT), PairHandler)
    server.pair_page = pairing_page()
    server.pair_svg = svg
    return server


def main():
    parser = argparse.ArgumentParser(description="Zobrazí párovací QR kód MAX6 pouze na tomto PC.")
    parser.add_argument("--address", required=True, type=hotspot_address, help="Místní IPv4 adresa Wi-Fi hotspotu.")
    runtime = Path(os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}")
    parser.add_argument("--key-file", type=Path, default=runtime / "btsmapa-max6-phone/pair.key",
                        help="Soukromý párovací soubor sdílený s místní službou hotspotu.")
    args = parser.parse_args()
    try:
        with make_pair_server(args.address, load_or_create_key(args.key_file)) as server:
            print(f"Párování telefonu otevřete na tomto PC na http://127.0.0.1:{PAIR_PORT}/", flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        pass
    except (OSError, ValueError, RuntimeError) as error:
        raise SystemExit(f"Párování MAX6 nelze spustit. {error}") from None


if __name__ == "__main__":
    main()
