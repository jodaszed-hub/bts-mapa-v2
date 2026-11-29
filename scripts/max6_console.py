#!/usr/bin/env python3
"""Read the radio status of a locally connected O₂ MAX6 on Linux."""

import argparse
from contextlib import suppress
import getpass
import ipaddress
import json
from pathlib import Path
import re
import socket
import subprocess
import sys
import time
import warnings

from max6_admin_store import Max6AdminStore
from max6_commission import BAND_MODES, admin_band_modes, commission
from max6_session import Max6Error, Max6Session


GATEWAY = '192.168.0.1'
SETUP_NOTICE = ('Souhlasíte se smlouvou výrobce. Heslo ze štítku zůstane uživatelským heslem této MAX6. '
                'Volitelné aktualizace a sdílení se přeskočí.')


class ConsoleError(Exception):
    pass


def ip_rows(*args):
    try:
        result = subprocess.run(['ip', '-j', '-4', *args], timeout=3, check=True,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        return json.loads(result.stdout)
    except FileNotFoundError as exc:
        raise ConsoleError('Pro hledání síťové karty je potřeba příkaz ip (iproute2).') from exc
    except (subprocess.SubprocessError, ValueError):
        return []


def interface_groups(interface):
    if interface is not None:
        try:
            socket.if_nametoindex(interface)
        except (OSError, ValueError) as exc:
            raise ConsoleError('Zadaná síťová karta v tomto počítači není dostupná.') from exc
        return [[interface]]

    gateway = ipaddress.IPv4Address(GATEWAY)
    direct = set()
    for row in ip_rows('addr', 'show', 'up'):
        for address in row.get('addr_info', []):
            if address.get('family') != 'inet' or address.get('scope') != 'global':
                continue
            local = ipaddress.IPv4Interface(f"{address['local']}/{address['prefixlen']}")
            if gateway in local.network and gateway != local.ip:
                direct.add(row['ifname'])
    routes = ip_rows('route', 'get', GATEWAY)
    for route in routes:
        if route.get('dev') and route.get('type', 'unicast') == 'unicast' and not route.get('gateway'):
            direct.add(route['dev'])
    usb = {name for name in direct if any(
        re.fullmatch(r'usb\d+', part) for part in Path('/sys/class/net', name, 'device').resolve().parts)}
    return [sorted(usb), sorted(direct - usb)]


def find_antenna(interface):
    for group in interface_groups(interface):
        found = []
        try:
            for name in group:
                session = Max6Session(name, GATEWAY)
                try:
                    if session.identify():
                        found.append((name, session))
                        continue
                except Max6Error:
                    if interface:
                        raise
                finally:
                    if not any(item[1] is session for item in found):
                        with suppress(Max6Error, OSError):
                            session.close()
            if len(found) == 1:
                return found.pop()
            if found:
                names = ', '.join(name for name, _ in found)
                raise ConsoleError(f'Na více kartách je MAX6 ({names}). Vyberte jednu pomocí --interface.')
        finally:
            for _, session in found:
                with suppress(Max6Error, OSError):
                    session.close()
    raise ConsoleError(f'Na {GATEWAY} nebyla rozpoznána MAX6. Zkontrolujte připojení k anténě.')


def ask_password(prompt='Uživatelské heslo této MAX6 (u nové antény ze štítku): '):
    # Refuse getpass's echoing fallback on redirected stdin or terminals without echo control.
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('error', getpass.GetPassWarning)
            password = getpass.getpass(prompt)
    except (EOFError, getpass.GetPassWarning) as exc:
        raise ConsoleError('Pro skryté zadání hesla spusťte čtečku v interaktivním terminálu.') from exc
    if not password:
        raise ConsoleError('Heslo je prázdné.')
    return password


# Downlink EARFCN and lower edge in MHz for LTE bands used by European CPEs
# (3GPP TS 36.104 §5.7.3). Only compute a frequency when both band and channel fit.
LTE_DOWNLINK = {
    1: (0, 599, 2110), 3: (1200, 1949, 1805), 7: (2750, 3449, 2620),
    8: (3450, 3799, 925), 20: (6150, 6449, 791), 28: (9210, 9659, 758),
    32: (9920, 10359, 1452), 38: (37750, 38249, 2570), 40: (38650, 39649, 2300),
    41: (39650, 41589, 2496), 42: (41590, 43589, 3400), 43: (43590, 45589, 3600),
}
BAND_ENTRY = re.compile(r'(\d{1,3}(?:\.\d{1,2})?)\s*MHz\s*@\s*(\d{1,7})\s*\(\s*([NB])(\d{1,3})\s*\)', re.I)


def frequency_mhz(band, channel):
    if band.startswith('n'):  # 3GPP TS 38.104 §5.4.2 global NR raster
        if 0 <= channel < 600000:
            return channel * 0.005
        if 600000 <= channel <= 2016666:
            return 3000 + (channel - 600000) * 0.015
        if 2016667 <= channel <= 3279165:
            return 24250.08 + (channel - 2016667) * 0.060
    else:
        entry = LTE_DOWNLINK.get(int(band[1:]))
        if entry and entry[0] <= channel <= entry[1]:
            return entry[2] + (channel - entry[0]) * 0.1
    return None


def value(xml, tag, pattern):
    if xml is None:
        return ''
    raw = (xml.findtext(tag) or '').strip()
    return raw if re.fullmatch(pattern, raw, re.I) else ''


def connected_bands(signal):
    rows = []
    for mhz, channel, letter, number in BAND_ENTRY.findall(signal.findtext('band') or ''):
        band = ('n' if letter.upper() == 'N' else 'B') + number
        rows.append({'band': band, 'channel': int(channel), 'width': mhz + ' MHz'})
    return rows


def cell_rows(xml, tag, radio, neighbours=False):
    cells = []
    for row in ((xml.findtext(tag) or '') if xml is not None else '').split(';'):
        fields = [field.strip() for field in row.split(',')]
        if len(fields) != (7 if neighbours else 8):
            continue
        channel, band = fields[:2]
        band_pattern = r'N\d{1,3}' if radio == 'nr' else r'B\d{1,3}'
        if neighbours:
            band_pattern += f'(?:/{band_pattern})*'
        if not re.fullmatch(band_pattern, band, re.I) or not re.fullmatch(r'\d{1,7}', channel):
            continue
        width = ''
        if not neighbours and re.fullmatch(r'\d{1,3}(?:\.\d+)?\s*MHz', fields[2], re.I):
            width = re.sub(r'\s*MHz$', ' MHz', fields[2], flags=re.I)
        pci, *measurements = fields[-5:]
        cell = {'band': band.lower() if radio == 'nr' else band.upper(),
                'channel': int(channel), 'width': width}
        if re.fullmatch(r'\d{1,4}', pci) and int(pci) <= (1007 if radio == 'nr' else 503):
            cell['PCI'] = str(int(pci))
        for label, raw, unit in zip(('RSRP', 'RSRQ', 'RSSI', 'SINR'), measurements, ('dBm', 'dB', 'dBm', 'dB')):
            metric = re.fullmatch(rf'([+-]?\d+(?:\.\d+)?)\s*{unit}', raw, re.I)
            if metric:
                cell[label] = metric[1] + ' ' + unit
        cells.append(cell)
    return cells


def describe(signal, info=None, secondary=None, neighbours=None):
    lines = []
    mode = value(info, 'workmode', r'[\w /-]{1,24}')
    plmn = value(signal, 'plmn', r'\d{5,6}')
    if mode or plmn:
        lines.append(' · '.join(filter(None, (mode, 'PLMN ' + plmn if plmn else ''))))
    identity = value(signal, 'cell_id', r'(?:0x)?[0-9a-f]{1,16}')
    if identity and 0 < int(identity, 16) < 2**36:
        decimal = int(identity, 16)
        label = '5G NCI' if mode.upper() == 'NR-5GC' else 'ID buňky'
        lines.append(f'{label} {decimal} (hex {identity})')

    carriers = []
    for radio, tag, arfcn_tag in [('nr', 'nrseccell_list', 'nrearfcn'), ('lte', 'lteseccell_list', 'earfcn')]:
        cells = cell_rows(secondary, tag, radio)
        arfcn = value(signal, arfcn_tag, r'\d{1,7}')
        pci = value(signal, 'nrpci', r'\d{1,4}') if radio == 'nr' else ''
        if not pci and (radio == 'lte' or mode.upper() == 'NR-5GC'):
            pci = value(signal, 'pci', r'\d{1,4}')
        primary = [c for c in cells if str(c['channel']) == arfcn and pci and c.get('PCI') == pci]
        if len(primary) == 1:
            for cell in cells:
                cell['role'] = 'PCC' if cell is primary[0] else 'SCC'
        carriers.extend(cells)
    # The aggregate in device/signal may be present even when the detailed table is unavailable.
    detailed_channels = {(c['band'], c['channel']) for c in carriers}
    for cell in connected_bands(signal):
        if (cell['band'], cell['channel']) not in detailed_channels:
            carriers.append(cell)
    if carriers:
        lines.append('Připojené frekvence')
    for cell in carriers:
        parts = [cell.get('role'), cell['band']]
        freq = frequency_mhz(cell['band'], cell['channel'])
        if freq is not None:
            parts.append(f'{freq:.3f}'.rstrip('0').rstrip('.') + ' MHz')
        parts.extend([f"kanál {cell['channel']}", 'šířka ' + cell['width'] if cell['width'] else ''])
        parts.extend(key + ' ' + cell[key] for key in ('PCI', 'RSRP', 'RSRQ', 'RSSI', 'SINR') if key in cell)
        lines.append('  ' + ' · '.join(filter(None, parts)))

    # Preserve primary signal strength if the detailed carrier table was omitted by the firmware.
    if not any('RSRP' in c for c in carriers):
        for label, prefix in [('5G', 'nr'), ('LTE', '')]:
            metrics = []
            for field, unit in [('rsrp', 'dBm'), ('rsrq', 'dB'), ('sinr', 'dB')]:
                raw = value(signal, prefix + field, rf'[+-]?\d+(?:\.\d+)?\s*{unit}')
                if raw:
                    metrics.append(field.upper() + ' ' + re.sub(r'\s*dB', ' dB', raw, flags=re.I))
            if metrics:
                lines.append(f"{label} · " + ' · '.join(metrics))
    if not carriers:
        lines.append('Anténa zatím nehlásí připojené frekvence.')

    nearby = cell_rows(neighbours, 'nbrcell_nrlist', 'nr', True) + cell_rows(neighbours, 'nbrcell_ltelist', 'lte', True)
    if nearby:
        lines.append('Sousední buňky')
        for cell in nearby:
            parts = [cell['band'], f"kanál {cell['channel']}"]
            parts.extend(key + ' ' + cell[key] for key in ('PCI', 'RSRP') if key in cell)
            lines.append('  ' + ' · '.join(parts))
    return lines


def read_status(session, *, first_read=False):
    try:
        signal = session.get('device/signal')
    except Max6Error as exc:
        if first_read and session.factory_default is True and exc.code == '100003':
            raise ConsoleError('MAX6 přijala heslo. Pro měření dokončete první nastavení '
                               'pomocí --zprovoznit nebo ve správě antény.') from exc
        raise
    supplementary = {}
    for tag, path in [('info', 'device/information'), ('secondary', 'device/seccellinfo'),
                      ('neighbours', 'device/nbrcellinfo')]:
        try:
            supplementary[tag] = session.get(path)
        except Max6Error as exc:
            print(f'Doplňující údaje {path} nejsou dostupné ({exc}).', file=sys.stderr)
            supplementary[tag] = None
    return describe(signal, **supplementary)


def show_band_settings(session, password, store, save_admin):
    admin_password = None if save_admin else store.get()
    from_keyring = admin_password is not None
    if not from_keyring:
        if not save_admin:
            print('Pro uložení společného hesla do klíčenky použijte --ulozit-admin.')
        admin_password = ask_password('Společné administrátorské heslo MAX6: ')
    try:
        modes = admin_band_modes(session, password, admin_password)
    except Max6Error as exc:
        if from_keyring and exc.code == 'admin_rejected':
            raise ConsoleError('MAX6 odmítla uložené administrátorské heslo. '
                               'Pokud se společné heslo změnilo, nahraďte ho pomocí --ulozit-admin.') from exc
        raise
    if save_admin:
        if not store.save(admin_password):
            raise ConsoleError('Administrátorské heslo bylo ověřeno, ale uložení do systémové klíčenky selhalo.')
        print('Společné administrátorské heslo MAX6 je uložené v systémové klíčence.')
    print(f"Nastavení uzamčení · 4G {BAND_MODES[modes['lte']]} · 5G {BAND_MODES[modes['nr']]}", flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description='Načte připojené frekvence a sílu signálu z místní MAX6.',
                                     epilog='Pro měření stačí uživatelské heslo. Výběr pásem ve správě MAX6 '
                                            'má samostatné administrátorské heslo.')
    parser.add_argument('--interface', metavar='KARTA', help='síťová karta připojená k MAX6 (jinak automaticky)')
    parser.add_argument('--watch', action='store_true', help='opakovat odečet po třech sekundách do stisku Ctrl+C')
    parser.add_argument('--zprovoznit', action='store_true',
                        help='provést první nastavení rozpoznané nové MAX6. ' + SETUP_NOTICE)
    parser.add_argument('--pasma', action='store_true',
                        help='přečíst aktuální nastavení uzamčení 4G a 5G s použitím společného admin hesla')
    parser.add_argument('--ulozit-admin', action='store_true',
                        help='ověřit a uložit nebo nahradit společné administrátorské heslo MAX6 v klíčence '
                             'a přečíst nastavení pásem')
    parser.add_argument('--zapomenout-admin', action='store_true',
                        help='odstranit společné administrátorské heslo MAX6 z místní klíčenky')
    args = parser.parse_args(argv)
    if args.zapomenout_admin and (args.pasma or args.ulozit_admin or args.zprovoznit or args.watch or args.interface):
        parser.error('--zapomenout-admin použijte samostatně')
    try:
        store = Max6AdminStore()
        if args.zapomenout_admin:
            if not store.delete():
                raise ConsoleError('Klíčenka nepotvrdila odstranění administrátorského hesla MAX6.')
            print('Společné administrátorské heslo MAX6 bylo odstraněno z místní klíčenky.')
            return 0
        if args.ulozit_admin and not store.available():
            raise ConsoleError('Pro uložení administrátorského hesla zpřístupněte a odemkněte systémovou klíčenku.')
        name, session = find_antenna(args.interface)
        try:
            print(f'MAX6 · {name} · {GATEWAY}', flush=True)
            run_wizard = args.zprovoznit and session.factory_default is True
            if run_wizard:
                print('První nastavení MAX6. ' + SETUP_NOTICE, flush=True)
            if (args.pasma or args.ulozit_admin) and session.factory_default is True and not run_wizard:
                raise ConsoleError('Pro přístup do rozšířené správy nové antény přidejte --zprovoznit.')
            password = ask_password()
            if run_wizard:
                commission(session, password)
                session.close()
                session = Max6Session(name, GATEWAY)
                if not session.identify():
                    raise ConsoleError('Po prvním nastavení se nepodařilo na stejné kartě ověřit MAX6.')
            if args.pasma or args.ulozit_admin:
                show_band_settings(session, password, store, args.ulozit_admin)
            session.login(password)
            del password
            if run_wizard:
                print('První nastavení je dokončeno. Přihlášení k MAX6 je ověřené.', flush=True)
            first_read = not run_wizard
            while True:
                if args.watch:
                    print(time.strftime('\n%H:%M:%S'), flush=True)
                print('\n'.join(read_status(session, first_read=first_read)), flush=True)
                first_read = False
                if not args.watch:
                    break
                try:
                    time.sleep(3)
                except KeyboardInterrupt:
                    break
        finally:
            with suppress(Max6Error, OSError):
                session.close()
    except (Max6Error, ConsoleError, OSError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print('\nČtení bylo přerušeno.', file=sys.stderr)
        return 130
    return 0


if __name__ == '__main__':
    sys.exit(main())
