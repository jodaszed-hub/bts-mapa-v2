"""Validate and run the verified MAX6 web interface for a band-lock operation."""
import json
import re

from max6_commission import _run_browser
from max6_session import Max6Error

RADIOS = ('lte', 'nr')
ERRORS = {
    'invalid': (400, 'Neplatný výběr pásem.'),
    'needs_credentials': (401, 'Přihlaste se znovu k připojené MAX6.'),
    'admin_missing': (403, 'Pro Bandlock uložte admin heslo této MAX6 do místní klíčenky.'),
    'admin_rejected': (403, 'MAX6 odmítla uložené administrátorské heslo.'),
    'conflict': (409, 'Nastavení se změnilo nebo platnost formuláře vypršela. Načtěte ho znovu.'),
    'unsupported': (422, 'Tento režim uzamčení nelze pomocí mapy změnit.'),
    'unverified': (502, 'Uložení se nepodařilo ověřit. Před další změnou znovu načtěte stav antény.'),
    'unavailable': (503, 'Nastavení pásem na připojené MAX6 se nepodařilo načíst.'),
}


class BandError(Exception):
    def __init__(self, code, message=None):
        self.code = code
        self.status, default = ERRORS[code]
        super().__init__(message or default)


def strict_json(text):
    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError('Duplicate key')
        return obj
    return json.loads(text, object_pairs_hook=unique)


def _bands(numbers):
    if (not isinstance(numbers, list) or len(numbers) > 1024
            or any(type(number) is not int or not 1 <= number <= 1024 for number in numbers)
            or len(numbers) != len(set(numbers))):
        raise ValueError('Invalid band list')
    return sorted(numbers)


def normalize(state):
    if not isinstance(state, dict) or set(state) != set(RADIOS):
        raise ValueError('Invalid radio state')
    normalized = {}
    for radio, row in state.items():
        if not isinstance(row, dict) or set(row) != {'mode', 'bands', 'options'}:
            raise ValueError('Invalid row')
        mode = row['mode']
        bands = _bands(row['bands'])
        options = _bands(row['options'])
        if (mode not in ('auto', 'band', 'protected') or (mode == 'band') != bool(bands)
                or not set(bands).issubset(options)):
            raise ValueError('Invalid lock state')
        normalized[radio] = dict(mode=mode, bands=bands, options=options)
    return normalized


def form_nonce(form):
    if (not isinstance(form, dict) or set(form) != {'nonce', 'radio', 'mode', 'bands'}
            or not isinstance(form['nonce'], str) or not re.fullmatch(r'[\w-]{43}', form['nonce'], re.ASCII)):
        raise BandError('invalid')
    return form['nonce']


def apply_operation(form, baseline):
    if form['radio'] not in RADIOS or form['mode'] not in ('auto', 'band'):
        raise BandError('invalid')
    if any(row['mode'] == 'protected' for row in baseline.values()):
        raise BandError('unsupported')
    try:
        bands = _bands(form['bands'])
    except ValueError:
        raise BandError('invalid') from None
    if (bool(bands) != (form['mode'] == 'band') or
            not set(bands).issubset(baseline[form['radio']]['options'])):
        raise BandError('invalid')
    return dict(kind='apply', radio=form['radio'], mode=form['mode'], bands=bands, baseline=baseline)


def native_state(unit, password, admin, operation):
    applying = operation['kind'] == 'apply'
    unknown = 'unverified' if applying else 'unavailable'
    try:
        result = _run_browser(unit, 'max6_band_lock.cjs', dict(password=password, adminPassword=admin,
                              operation=operation), capture=True)
    except Max6Error as err:
        if err.code == 'user_rejected':
            raise BandError('needs_credentials', str(err)) from None
        if err.code == 'dependencies':
            raise BandError('unavailable', str(err)) from None
        raise BandError(unknown) from None
    except OSError:
        raise BandError(unknown) from None
    if result.returncode:
        codes = {4: 'unsupported', 6: 'admin_rejected', 7: 'conflict', 8: 'unsupported', 9: 'unverified'}
        raise BandError(codes.get(result.returncode, unknown))
    try:
        if not isinstance(result.stdout, str) or len(result.stdout) > 65536:
            raise ValueError
        state = normalize(strict_json(result.stdout))
    except (ValueError, TypeError, RecursionError):
        raise BandError(unknown) from None
    if applying:
        radio = operation['radio']
        expected = {**operation['baseline'], radio: {**operation['baseline'][radio],
                    'mode': operation['mode'], 'bands': operation['bands']}}
        if state != expected:
            raise BandError('unverified')
    return state


def summary(state):
    def label(radio, prefix):
        row = state[radio]
        if row['mode'] == 'band':
            return ', '.join(f'{prefix}{n}' for n in row['bands'])
        return 'bez uzamčení' if row['mode'] == 'auto' else 'jiný režim uzamčení'
    return f"Uzamčení · 4G {label('lte', 'B')} · 5G {label('nr', 'n')}"
