package cz.btsmapa.reader;

import org.json.JSONException;
import org.json.JSONObject;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.xml.sax.InputSource;
import org.xml.sax.SAXException;
import org.xml.sax.EntityResolver;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.StringReader;
import java.net.HttpCookie;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.net.URLConnection;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.crypto.Mac;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.PBEKeySpec;
import javax.crypto.spec.SecretKeySpec;
import javax.xml.parsers.DocumentBuilder;
import javax.xml.parsers.DocumentBuilderFactory;
import javax.xml.parsers.ParserConfigurationException;

/** A single MAX6 measurement session. Call on a worker thread. */
public final class Max6Client implements AutoCloseable {
    public interface Opener {
        URLConnection open(URL url) throws IOException;
    }

    private static final String BASE = "http://192.168.0.1";
    private static final String MODEL = "H362-383";
    private static final int MAX_BODY = 262144;
    private static final Pattern META = Pattern.compile("<meta\\b[^>]{1,4096}>", Pattern.CASE_INSENSITIVE);
    private static final Pattern ATTR = Pattern.compile("\\b(name|content)\\s*=\\s*([\"'])(.*?)\\2", Pattern.CASE_INSENSITIVE);
    private static final String[] TOKEN_HEADERS = {
        "__RequestVerificationTokenone", "__RequestVerificationTokentwo", "__RequestVerificationToken"
    };
    private final Opener opener;
    private final Map<String, String> cookies = new LinkedHashMap<>();
    private final ArrayDeque<String> tokens = new ArrayDeque<>();
    private boolean identified, authenticated, factoryDefault;

    public Max6Client() {
        this(new Opener() {
            public URLConnection open(URL url) throws IOException { return url.openConnection(Proxy.NO_PROXY); }
        });
    }

    public Max6Client(Opener opener) {
        this.opener = opener;
    }

    public synchronized boolean isFactoryDefault() {
        return factoryDefault;
    }

    static String field(Element root, String tag) {
        if (root != null) {
            for (Node n = root.getFirstChild(); n != null; n = n.getNextSibling()) {
                if (n.getNodeType() == Node.ELEMENT_NODE && tag.equals(n.getNodeName())) {
                    return n.getTextContent().trim();
                }
            }
        }
        return "";
    }

    static final class DeviceError extends IOException {
        final String code;
        DeviceError(String code) {
            super(reason(code));
            this.code = code;
        }

        boolean expired() {
            return code.equals("100003") || code.equals("125002") || code.equals("125003");
        }

        private static String reason(String code) {
            switch (code) {
                case "100002": return "Firmware tuto funkci nepodporuje.";
                case "100003": case "125002": case "125003": return "Přihlášení k MAX6 vypršelo.";
                case "108002": case "108006": return "MAX6 odmítla uživatelské heslo.";
                case "108003": return "Správa MAX6 je otevřená v jiné relaci.";
                case "108007": return "MAX6 dočasně blokuje další pokusy o přihlášení.";
                case "115002": return "Dokončete první nastavení ve správě MAX6.";
                default: return "MAX6 odmítla požadavek.";
            }
        }
    }

    static Element response(String xml) throws IOException {
        // Decode as UTF-8 before parsing. Reject all DTDs regardless of provider support for feature flags.
        if (xml.length() > MAX_BODY || xml.indexOf('\0') >= 0 || xml.contains("<!DOCTYPE") || xml.contains("<!ENTITY")) {
            throw new IOException("Neplatná XML odpověď antény.");
        }
        try {
            DocumentBuilderFactory f = DocumentBuilderFactory.newInstance();
            f.setExpandEntityReferences(false);
            DocumentBuilder parser = f.newDocumentBuilder();
            parser.setEntityResolver(new EntityResolver() {
                public InputSource resolveEntity(String publicId, String systemId) throws SAXException {
                    throw new SAXException("External entity");
                }
            });
            String text = xml.startsWith("\uFEFF") ? xml.substring(1) : xml;
            Element root = parser.parse(new InputSource(new StringReader(text))).getDocumentElement();
            if (root != null && "response".equals(root.getTagName())) return root;
            if (root != null && "error".equals(root.getTagName())) throw new DeviceError(field(root, "code"));
        } catch (SAXException | ParserConfigurationException e) {
            throw new IOException("Neplatná XML odpověď antény.");
        }
        throw new IOException("Neočekávaná odpověď antény.");
    }

    private static boolean validToken(String token) {
        return token != null && token.matches("[!-~]{1,1024}");
    }

    private String request(String path, String xmlBody, boolean credentialed) throws IOException {
        HttpURLConnection conn = (HttpURLConnection)opener.open(new URL(BASE + path));
        try {
            conn.setConnectTimeout(3500);
            conn.setReadTimeout(5000);
            conn.setInstanceFollowRedirects(false);
            conn.setUseCaches(false);
            conn.setRequestProperty("Accept", "*/*");
            conn.setRequestProperty("Referer", BASE + "/");
            if (credentialed && !cookies.isEmpty()) {
                StringBuilder value = new StringBuilder();
                for (Map.Entry<String, String> c : cookies.entrySet()) {
                    if (value.length() > 0) value.append("; ");
                    value.append(c.getKey()).append('=').append(c.getValue());
                }
                conn.setRequestProperty("Cookie", value.toString());
            }
            if (xmlBody != null) {
                if (tokens.isEmpty()) throw new IOException("MAX6 neposkytla ověřovací token.");
                byte[] body = xmlBody.getBytes(StandardCharsets.UTF_8);
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(body.length);
                conn.setRequestProperty("Origin", BASE);
                conn.setRequestProperty("Content-Type", "application/xml");
                conn.setRequestProperty("__RequestVerificationToken", tokens.size() > 1 ? tokens.removeFirst() : tokens.getFirst());
                try (OutputStream out = conn.getOutputStream()) { out.write(body); }
            }
            if (conn.getResponseCode() != 200) throw new IOException("Správa MAX6 neodpověděla očekávaným způsobem.");
            ByteArrayOutputStream collected = new ByteArrayOutputStream();
            try (InputStream in = conn.getInputStream()) {
                byte[] chunk = new byte[4096];
                for (int n; (n = in.read(chunk)) != -1;) {
                    if (collected.size() + n > MAX_BODY) throw new IOException("Odpověď MAX6 je příliš velká.");
                    collected.write(chunk, 0, n);
                }
            }
            if (credentialed) {
                for (Map.Entry<String, List<String>> h : conn.getHeaderFields().entrySet()) {
                    if (!"Set-Cookie".equalsIgnoreCase(h.getKey())) continue;
                    for (String value : h.getValue()) {
                        try {
                            for (HttpCookie c : HttpCookie.parse(value)) {
                                if (c.hasExpired()) cookies.remove(c.getName());
                                else if (c.getName().matches("[a-zA-Z0-9_-]{1,64}") &&
                                         c.getValue().matches("[!-:<-~]{0,2048}")) cookies.put(c.getName(), c.getValue());
                            }
                        } catch (IllegalArgumentException ignored) { /* Ignore malformed response cookie. */ }
                    }
                }
                ArrayDeque<String> next = new ArrayDeque<>();
                for (String name : TOKEN_HEADERS) {
                    String token = conn.getHeaderField(name);
                    if (validToken(token)) next.add(token);
                }
                if (!next.isEmpty()) { tokens.clear(); tokens.addAll(next); }
            }
            return new String(collected.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            conn.disconnect();
        }
    }

    public synchronized boolean identify() throws IOException {
        identified = false;
        factoryDefault = false;
        String raw = request("/api/device/basic_information", null, false);
        Element basic;
        try { basic = response(raw); }
        catch (IOException e) { discard(); return false; }
        identified = MODEL.equalsIgnoreCase(field(basic, "devicename"));
        if (!identified) { discard(); return false; }
        factoryDefault = "1".equals(field(basic, "restore_default_status"));
        return true;
    }

    private static String hex(byte[] bytes) {
        char[] digits = "0123456789abcdef".toCharArray();
        char[] text = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            text[2*i] = digits[(bytes[i] & 255) >>> 4];
            text[2*i + 1] = digits[bytes[i] & 15];
        }
        return new String(text);
    }

    private static byte[] decodeHex(String text) {
        byte[] bytes = new byte[text.length()/2];
        for (int i = 0; i < bytes.length; i++) bytes[i] = (byte)Integer.parseInt(text.substring(2*i, 2*i + 2), 16);
        return bytes;
    }

    private static byte[] hmac(byte[] key, byte[] data) throws GeneralSecurityException {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key, "HmacSHA256"));
        return mac.doFinal(data);
    }

    // PBKDF2-HMAC-SHA256 with one 32-byte output block for Android 6 and 7.
    // These versions provide the HMAC primitive but not its SecretKeyFactory.
    static byte[] deriveLegacy(String password, byte[] salt, int count) throws GeneralSecurityException {
        byte[] raw = password.getBytes(StandardCharsets.UTF_8);
        Mac mac = Mac.getInstance("HmacSHA256");
        try {
            mac.init(new SecretKeySpec(raw, "HmacSHA256"));
        } finally { Arrays.fill(raw, (byte)0); }
        mac.update(salt);
        byte[] previous = mac.doFinal(new byte[] {0, 0, 0, 1});
        byte[] result = previous.clone();
        for (int iteration = 1; iteration < count; iteration++) {
            previous = mac.doFinal(previous);
            for (int i = 0; i < result.length; i++) result[i] ^= previous[i];
        }
        Arrays.fill(previous, (byte)0);
        return result;
    }

    static byte[][] proof(String password, String nonce, Element challenge) throws IOException {
        String salt = field(challenge, "salt"), count = field(challenge, "iterations"), server = field(challenge, "servernonce");
        if (!salt.matches("(?:[0-9A-Fa-f]{2}){8,128}") || !count.matches("[0-9]{1,7}") ||
            Integer.parseInt(count) < 1 || Integer.parseInt(count) > 1000000 || !server.startsWith(nonce) ||
            !server.matches("[A-Za-z0-9+/=_-]{65,512}")) throw new IOException("Nepodporovaná přihlašovací výzva MAX6.");
        byte[] saltBytes = decodeHex(salt);
        int iterations = Integer.parseInt(count);
        PBEKeySpec spec = new PBEKeySpec(password.toCharArray(), saltBytes, iterations, 256);
        byte[] salted = null;
        try {
            try {
                salted = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).getEncoded();
            } catch (NoSuchAlgorithmException olderAndroid) {
                salted = deriveLegacy(password, saltBytes, iterations);
            }
            byte[] message = (nonce + "," + server + "," + server).getBytes(StandardCharsets.US_ASCII);
            // The firmware uses its labels and authentication message as HMAC keys.
            byte[] client = hmac("Client Key".getBytes(StandardCharsets.US_ASCII), salted);
            byte[] signature = hmac(message, MessageDigest.getInstance("SHA-256").digest(client));
            for (int i = 0; i < client.length; i++) client[i] ^= signature[i];
            byte[] serverKey = hmac("Server Key".getBytes(StandardCharsets.US_ASCII), salted);
            return new byte[][] {client, hmac(message, serverKey)};
        } catch (GeneralSecurityException e) {
            throw new IOException("Zařízení nepodporuje ověření hesla MAX6.");
        } finally {
            spec.clearPassword();
            if (salted != null) Arrays.fill(salted, (byte)0);
        }
    }

    public synchronized void login(String password) throws IOException {
        if (password == null || password.isEmpty() || password.length() > 512) throw new IOException("Zadejte uživatelské heslo MAX6.");
        // Re-identify immediately before issuing a challenge, even after an earlier discovery.
        if (!identify()) throw new IOException("Na 192.168.0.1 není rozpoznaná MAX6.");
        if (authenticated) return;
        cookies.clear();
        tokens.clear();
        try {
            String html = request("/", null, true);
            Matcher meta = META.matcher(html);
            ArrayDeque<String> found = new ArrayDeque<>();
            while (meta.find()) {
                Matcher attr = ATTR.matcher(meta.group());
                String name = null, content = null;
                while (attr.find()) {
                    if ("name".equalsIgnoreCase(attr.group(1))) name = attr.group(3);
                    else content = attr.group(3);
                }
                if ("csrf_token".equals(name) && validToken(content)) found.addLast(content);
            }
            if (!found.isEmpty()) { tokens.clear(); tokens.addAll(found); }
            if (tokens.isEmpty()) {
                String fallback = field(response(request("/api/webserver/token", null, true)), "token");
                if (validToken(fallback)) tokens.add(fallback);
            }
            byte[] random = new byte[32];
            new SecureRandom().nextBytes(random);
            String nonce = hex(random);
            Element challenge = response(request("/api/user/challenge_login",
                "<request><username>admin</username><firstnonce>" + nonce + "</firstnonce><mode>1</mode></request>", true));
            byte[][] proof = proof(password, nonce, challenge);
            Element reply = response(request("/api/user/authentication_login",
                "<request><clientproof>" + hex(proof[0]) + "</clientproof><finalnonce>" +
                field(challenge, "servernonce") + "</finalnonce></request>", true));
            String signed = field(reply, "serversignature");
            if (!signed.matches("[0-9a-fA-F]{64}") || !MessageDigest.isEqual(proof[1], decodeHex(signed))) {
                throw new IOException("Nepodařilo se ověřit podpis přihlášené MAX6.");
            }
            authenticated = true;
        } finally {
            if (!authenticated) discard();
        }
    }

    private Element auxiliary(String path) throws IOException {
        try { return response(request(path, null, true)); }
        catch (DeviceError e) { if ("100002".equals(e.code)) return null; throw e; }
    }

    public synchronized JSONObject status() throws IOException {
        try {
            if (identified && authenticated) {
                try {
                    Element signal = response(request("/api/device/signal", null, true));
                    return Max6Radio.snapshot(signal, auxiliary("/api/device/information"),
                            auxiliary("/api/device/seccellinfo"), auxiliary("/api/device/nbrcellinfo"));
                } catch (DeviceError e) {
                    if (!e.expired()) throw e;
                    discard();
                }
            }
            return new JSONObject().put("state", "needs_credentials");
        } catch (JSONException e) {
            throw new IOException("Neočekávaný formát měření MAX6.");
        }
    }

    // For the official, origin-restricted firmware WebView in this app only.
    synchronized String firmwareCookie() {
        String cookie = cookies.get("SessionID");
        return identified && authenticated && cookie != null && cookie.matches("[A-Za-z0-9+/=_-]{1,2048}")
                ? "SessionID=" + cookie : "";
    }

    public synchronized void discard() {
        authenticated = identified = factoryDefault = false;
        tokens.clear();
        cookies.clear();
    }

    @Override public synchronized void close() {
        try {
            if (identified && authenticated) request("/api/user/logout", "<request><Logout>1</Logout></request>", true);
        } catch (IOException ignored) {
            // Always release the local session, including when the unit has disconnected.
        } finally { discard(); }
    }
}
