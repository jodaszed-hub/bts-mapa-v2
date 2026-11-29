"""Linux IPv4 link information shared by the local antenna readers."""
import ipaddress
import json
import re
import subprocess


LAN_NETWORKS = tuple(map(ipaddress.IPv4Network, ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')))
MAC_RE = re.compile(r'(?:[0-9a-f]{2}:){5}[0-9a-f]{2}', re.I)


def ip_data(*args):
    result = subprocess.run(['ip', '-j', *args], check=True, capture_output=True, timeout=2)
    return json.loads(result.stdout)


def parse_mac(value):
    if isinstance(value, str) and MAC_RE.fullmatch(value) and int(value.replace(':', ''), 16):
        return value.lower()
    return None


def peer_mac(device):
    rows = ip_data('-4', 'neigh', 'show', 'to', device['address'], 'dev', device['interface'])
    for row in rows:
        # Some iproute2 versions omit the dev field when the command filters by it.
        if row.get('dst') == device['address'] and row.get('dev', device['interface']) == device['interface']:
            if not {'FAILED', 'INCOMPLETE'}.intersection(row.get('state', [])):
                return parse_mac(row.get('lladdr'))
    return None
