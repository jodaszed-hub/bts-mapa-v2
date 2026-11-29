package cz.btsmapa.reader;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import org.w3c.dom.Element;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Select only recognized radio fields from the four status responses. */
final class Max6Radio {
    private static final String[] NAMES = {"RSRP", "RSRQ", "RSSI", "SINR"};
    private static final String[] UNITS = {"dBm", "dB", "dBm", "dB"};
    private static final Pattern BAND_ENTRY = Pattern.compile(
            "(\\d{1,3}(?:\\.\\d{1,2})?)\\s*MHz\\s*@\\s*(\\d{1,7})\\s*\\(\\s*([NB])(\\d{1,3})\\s*\\)", Pattern.CASE_INSENSITIVE);
    // 3GPP TS 36.104: band, lower EARFCN, upper EARFCN, lower downlink frequency in MHz.
    private static final int[][] LTE = {
        {1,0,599,2110}, {3,1200,1949,1805}, {7,2750,3449,2620}, {8,3450,3799,925},
        {20,6150,6449,791}, {28,9210,9659,758}, {32,9920,10359,1452}, {38,37750,38249,2570},
        {40,38650,39649,2300}, {41,39650,41589,2496}, {42,41590,43589,3400}, {43,43590,45589,3600}
    };

    private static final class Cell {
        String band, width = "", pci = "", role = "";
        final String[] metrics = {"", "", "", ""};
        int channel;
    }

    private static String selected(Element xml, String tag, String format) {
        String raw = Max6Client.field(xml, tag);
        return raw.matches(format) ? raw : "";
    }

    private static String metric(String raw, String unit) {
        Matcher m = Pattern.compile("([+-]?\\d+(?:\\.\\d+)?)\\s*" + unit, Pattern.CASE_INSENSITIVE).matcher(raw);
        return m.matches() ? m.group(1) + " " + unit : "";
    }

    private static void add(List<String> parts, String value) {
        if (!value.isEmpty()) parts.add(value);
    }

    private static String joined(List<String> parts) {
        StringBuilder text = new StringBuilder();
        for (String part : parts) {
            if (text.length() > 0) text.append(" · ");
            text.append(part);
        }
        return text.toString();
    }

    private static List<Cell> cells(Element xml, String tag, boolean nr, boolean neighbours) {
        List<Cell> result = new ArrayList<>();
        String bandPattern = nr ? "N\\d{1,3}" : "B\\d{1,3}";
        if (neighbours) bandPattern += "(?:/" + bandPattern + ")*";
        for (String line : Max6Client.field(xml, tag).split(";")) {
            String[] f = line.split(",", -1);
            if (f.length != (neighbours ? 7 : 8)) continue;
            for (int i = 0; i < f.length; i++) f[i] = f[i].trim();
            if (!f[0].matches("\\d{1,7}") || !f[1].matches("(?i)" + bandPattern)) continue;
            Cell c = new Cell();
            c.band = nr ? f[1].toLowerCase(Locale.ROOT) : f[1].toUpperCase(Locale.ROOT);
            c.channel = Integer.parseInt(f[0]);
            if (!neighbours && f[2].matches("(?i)\\d{1,3}(?:\\.\\d+)?\\s*MHz")) {
                c.width = f[2].replaceFirst("(?i)\\s*MHz$", " MHz");
            }
            int pi = f.length - 5;
            if (f[pi].matches("\\d{1,4}") && Integer.parseInt(f[pi]) <= (nr ? 1007 : 503)) {
                c.pci = Integer.toString(Integer.parseInt(f[pi]));
            }
            for (int i = 0; i < NAMES.length; i++) c.metrics[i] = metric(f[pi + 1 + i], UNITS[i]);
            result.add(c);
        }
        return result;
    }

    private static List<Cell> carriers(Element signal, Element secondary, String mode) {
        List<Cell> result = new ArrayList<>();
        for (boolean nr : new boolean[] {true, false}) {
            List<Cell> rows = cells(secondary, nr ? "nrseccell_list" : "lteseccell_list", nr, false);
            String arfcn = selected(signal, nr ? "nrearfcn" : "earfcn", "\\d{1,7}");
            String pci = nr ? selected(signal, "nrpci", "\\d{1,4}") : "";
            if (pci.isEmpty() && (!nr || "NR-5GC".equalsIgnoreCase(mode))) pci = selected(signal, "pci", "\\d{1,4}");
            int matches = 0;
            Cell primary = null;
            for (Cell c : rows) {
                if (!pci.isEmpty() && c.pci.equals(pci) && Integer.toString(c.channel).equals(arfcn)) {
                    matches++;
                    primary = c;
                }
            }
            if (matches == 1) for (Cell c : rows) c.role = c == primary ? "PCC" : "SCC";
            result.addAll(rows);
        }
        Set<String> detailed = new HashSet<>();
        for (Cell cell : result) detailed.add(cell.band + ":" + cell.channel);
        Matcher m = BAND_ENTRY.matcher(Max6Client.field(signal, "band"));
        while (m.find()) {
            Cell cell = new Cell();
            cell.band = (m.group(3).equalsIgnoreCase("N") ? "n" : "B") + m.group(4);
            cell.channel = Integer.parseInt(m.group(2));
            cell.width = m.group(1) + " MHz";
            if (detailed.add(cell.band + ":" + cell.channel)) result.add(cell);
        }
        return result;
    }

    private static String frequency(Cell c) {
        long khz = -1;
        if (c.band.startsWith("n")) {
            // 3GPP TS 38.104 global NR-ARFCN raster.
            if (c.channel < 600000) khz = c.channel * 5L;
            else if (c.channel <= 2016666) khz = 3000000L + (c.channel - 600000L) * 15L;
            else if (c.channel <= 3279165) khz = 24250080L + (c.channel - 2016667L) * 60L;
        } else {
            int band = Integer.parseInt(c.band.substring(1));
            for (int[] row : LTE) {
                if (band == row[0] && row[1] <= c.channel && c.channel <= row[2]) {
                    khz = row[3] * 1000L + (c.channel - row[1]) * 100L;
                    break;
                }
            }
        }
        return khz < 0 ? "" : BigDecimal.valueOf(khz, 3).stripTrailingZeros().toPlainString() + " MHz";
    }

    static JSONObject snapshot(Element signal, Element info, Element secondary, Element neighbours) throws JSONException {
        JSONArray lines = new JSONArray();
        String mode = selected(info, "workmode", "[a-zA-Z0-9_ /-]{1,24}");
        String plmn = selected(signal, "plmn", "\\d{5,6}");
        List<String> network = new ArrayList<>();
        add(network, mode);
        if (!plmn.isEmpty()) network.add("PLMN " + plmn);
        if (!network.isEmpty()) lines.put(joined(network));

        String raw = selected(signal, "cell_id", "(?i)(?:0x)?[0-9a-f]{1,16}");
        BigInteger identity = raw.isEmpty() ? BigInteger.ZERO : new BigInteger(raw.replaceFirst("(?i)^0x", ""), 16);
        boolean validCell = identity.signum() > 0 && identity.bitLength() <= 36;
        boolean standalone = "NR-5GC".equalsIgnoreCase(mode);
        if (validCell) lines.put((standalone ? "5G NCI " : "ID buňky ") + identity + " (hex " + raw + ")");

        List<Cell> carriers = carriers(signal, secondary, mode);
        if (!carriers.isEmpty()) lines.put("Připojené frekvence");
        boolean hasRsrp = false;
        for (Cell c : carriers) {
            List<String> parts = new ArrayList<>();
            add(parts, c.role);
            parts.add(c.band);
            add(parts, frequency(c));
            parts.add("kanál " + c.channel);
            if (!c.width.isEmpty()) parts.add("šířka " + c.width);
            if (!c.pci.isEmpty()) parts.add("PCI " + c.pci);
            if (!c.metrics[0].isEmpty()) hasRsrp = true;
            for (int i = 0; i < NAMES.length; i++) {
                if (!c.metrics[i].isEmpty()) parts.add(NAMES[i] + " " + c.metrics[i]);
            }
            lines.put("  " + joined(parts));
        }
        if (!hasRsrp) {
            for (boolean nr : new boolean[] {true, false}) {
                List<String> strengths = new ArrayList<>();
                strengths.add(nr ? "5G" : "LTE");
                for (int i : new int[] {0, 1, 3}) {
                    String field = (nr ? "nr" : "") + NAMES[i].toLowerCase(Locale.ROOT);
                    String value = metric(Max6Client.field(signal, field), UNITS[i]);
                    if (!value.isEmpty()) strengths.add(NAMES[i] + " " + value);
                }
                if (strengths.size() > 1) lines.put(joined(strengths));
            }
        }
        if (carriers.isEmpty()) lines.put("Anténa zatím nehlásí připojené frekvence.");
        List<Cell> nearby = cells(neighbours, "nbrcell_nrlist", true, true);
        nearby.addAll(cells(neighbours, "nbrcell_ltelist", false, true));
        if (!nearby.isEmpty()) lines.put("Sousední buňky");
        for (Cell cell : nearby) {
            List<String> parts = new ArrayList<>();
            parts.add(cell.band);
            parts.add("kanál " + cell.channel);
            if (!cell.pci.isEmpty()) parts.add("PCI " + cell.pci);
            if (!cell.metrics[0].isEmpty()) parts.add("RSRP " + cell.metrics[0]);
            lines.put("  " + joined(parts));
        }
        JSONObject result = new JSONObject().put("state", validCell || !carriers.isEmpty() ? "connected" : "disconnected")
                .put("lines", lines);
        if (!plmn.isEmpty()) result.put("plmn", plmn);
        if (validCell && standalone) result.put("nci", identity.toString());
        return result;
    }
}
