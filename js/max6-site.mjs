import { exactServingSites } from './h5-map.mjs?v=20';

export function matchMax6Site(reading, operator, sites) {
    if (reading?.state !== 'connected') return null;
    const { nci, plmn } = reading;
    if ((plmn !== '23002' && plmn !== '23001') || typeof nci !== 'string' || !/^\d{1,11}$/.test(nci)) {
        return { status: 'unmapped' };
    }
    const id = BigInt(nci);
    if (id === 0n || id >= 2n ** 36n) return { status: 'unmapped' };
    const network = plmn === '23002' ? 'o2' : 'tmobile';
    if (network !== operator) return { status: 'filtered' };

    const matches = exactServingSites(sites, { radio: 'nr', id: id.toString() });
    if (matches.length === 1) return { status: 'matched', site: matches[0] };
    return { status: matches.length ? 'ambiguous' : 'unmapped' };
}
