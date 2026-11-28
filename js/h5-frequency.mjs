// 3GPP TS 36.104, table 5.7.3-1. Each row is [band, first DL EARFCN, last DL EARFCN, first MHz].
// https://www.etsi.org/deliver/etsi_ts/136100_136199/136104/19.02.00_60/ts_136104v190200p.pdf
const lteDownlink = [
    [1, 0, 599, 2110],
    [2, 600, 1199, 1930],
    [3, 1200, 1949, 1805],
    [4, 1950, 2399, 2110],
    [5, 2400, 2649, 869],
    [6, 2650, 2749, 875],
    [7, 2750, 3449, 2620],
    [8, 3450, 3799, 925],
    [9, 3800, 4149, 1844.9],
    [10, 4150, 4749, 2110],
    [11, 4750, 4949, 1475.9],
    [12, 5010, 5179, 729],
    [13, 5180, 5279, 746],
    [14, 5280, 5379, 758],
    [17, 5730, 5849, 734],
    [18, 5850, 5999, 860],
    [19, 6000, 6149, 875],
    [20, 6150, 6449, 791],
    [21, 6450, 6599, 1495.9],
    [22, 6600, 7399, 3510],
    [23, 7500, 7699, 2180],
    [24, 7700, 8039, 1525],
    [25, 8040, 8689, 1930],
    [26, 8690, 9039, 859],
    [27, 9040, 9209, 852],
    [28, 9210, 9659, 758],
    [29, 9660, 9769, 717],
    [30, 9770, 9869, 2350],
    [31, 9870, 9919, 462.5],
    [32, 9920, 10359, 1452],
    [33, 36000, 36199, 1900],
    [34, 36200, 36349, 2010],
    [35, 36350, 36949, 1850],
    [36, 36950, 37549, 1930],
    [37, 37550, 37749, 1910],
    [38, 37750, 38249, 2570],
    [39, 38250, 38649, 1880],
    [40, 38650, 39649, 2300],
    [41, 39650, 41589, 2496],
    [42, 41590, 43589, 3400],
    [43, 43590, 45589, 3600],
    [44, 45590, 46589, 703],
    [45, 46590, 46789, 1447],
    [46, 46790, 54539, 5150],
    [47, 54540, 55239, 5855],
    [48, 55240, 56739, 3550],
    [49, 56740, 58239, 3550],
    [50, 58240, 59089, 1432],
    [51, 59090, 59139, 1427],
    [52, 59140, 60139, 3300],
    [53, 60140, 60254, 2483.5],
    [54, 60255, 60304, 1670],
    [65, 65536, 66435, 2110],
    [66, 66436, 67335, 2110],
    [67, 67336, 67535, 738],
    [68, 67536, 67835, 753],
    [69, 67836, 68335, 2570],
    [70, 68336, 68585, 1995],
    [71, 68586, 68935, 617],
    [72, 68936, 68985, 461],
    [73, 68986, 69035, 460],
    [74, 69036, 69465, 1475],
    [75, 69466, 70315, 1432],
    [76, 70316, 70365, 1427],
    [85, 70366, 70545, 728],
    [87, 70546, 70595, 420],
    [88, 70596, 70645, 422],
    [103, 70646, 70655, 757],
    [106, 70656, 70705, 935],
    [107, 70706, 71105, 612],
    [108, 71106, 73385, 470],
    [111, 73386, 73485, 1820],
    [112, 73486, 74865, 470],
    [113, 74866, 75785, 606],
];

// 3GPP TS 38.104, tables 5.4.2.1-1 (global raster) and 5.4.2.3-1 (per-band DL raster).
// https://www.etsi.org/deliver/etsi_ts/138100_138199/138104/19.04.00_60/ts_138104v190400p.pdf
// All advertised H5 NR bands. A row contains [first, last, step] in NR-ARFCN units.
// The 30-kHz rasters of n41/n77/n78 are subsets of their 15-kHz rasters.
const nrDownlink = new Map([
    [1,  [422000, 434000, 20]],
    [3,  [361000, 376000, 20]],
    [5,  [173800, 178800, 20]],
    [7,  [524000, 538000, 20]],
    [8,  [185000, 192000, 20]],
    [20, [158200, 164200, 20]],
    [28, [151600, 160600, 20]],
    [38, [514000, 524000, 20]],
    [40, [460000, 480000, 20]],
    [41, [499200, 537999, 3]],
    [77, [620000, 680000, 1]],
    [78, [620000, 653333, 1]],
]);

function unsignedInteger(input) {
    if (typeof input === 'string' && /^\d+$/.test(input.trim())) input = Number(input.trim());
    return Number.isSafeInteger(input) && input >= 0 ? input : null;
}

function lteDownlinkFor(channel) {
    return lteDownlink.find(([, first, last]) => channel >= first && channel <= last);
}

export function lteBandForDownlink(arfcn) {
    const channel = unsignedInteger(arfcn);
    return channel === null ? null : lteDownlinkFor(channel)?.[0] ?? null;
}

// Returns the LTE downlink channel frequency or NR RF reference frequency in MHz.
export function channelFrequencyMHz(radio, arfcn) {
    const channel = unsignedInteger(arfcn);
    if (channel === null) return null;
    if (radio === 'nr') {
        if (channel <= 599999) return channel * 5 / 1000;
        if (channel <= 2016666) return (3000000 + (channel - 600000) * 15) / 1000;
        if (channel <= 3279165) return (24250080 + (channel - 2016667) * 60) / 1000;
        return null;
    }
    if (radio !== 'lte') return null;
    const range = lteDownlinkFor(channel);
    if (!range) return null;
    const [, first, , firstMHz] = range;
    return (firstMHz * 10 + channel - first) / 10;
}

// When the modem supplies only a numeric band, require a matching downlink raster.
export function radioForBandChannel(bandNumber, arfcn) {
    const band = unsignedInteger(bandNumber);
    const channel = unsignedInteger(arfcn);
    if (band === null || channel === null) return null;
    const nrRange = nrDownlink.get(band);
    if (!nrRange) return null;
    const [first, last, step] = nrRange;
    const lte = lteDownlinkFor(channel)?.[0] === band;
    const nr = (channel >= first && channel <= last && (channel - first) % step === 0)
        || (band === 28 && channel === 155608); // Additional n28 raster point for 40 MHz.
    if (lte === nr) return null;
    return lte ? 'lte' : 'nr';
}
