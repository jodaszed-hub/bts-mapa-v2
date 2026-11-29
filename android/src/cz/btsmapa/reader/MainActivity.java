package cz.btsmapa.reader;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Dialog;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.View;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Toast;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

/** A private packaged map. The virtual HTTPS origin is served ONLY inside this WebView. */
public final class MainActivity extends Activity {
    private static final String ORIGIN = "https://127.0.0.1";
    private static final String MAP = ORIGIN + "/?max6=1";
    private static final String WIFI_HINT = "Připojte telefon k Wi-Fi routeru s anténou MAX6.";
    private final String actionToken = UUID.randomUUID().toString();
    private final Handler ui = new Handler(Looper.getMainLooper());
    // This serial executor owns the MAX6 session and all network operations.
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final Object pending = new Object();
    private boolean readPending;
    private volatile boolean active, closed, managing, pageReady;
    private volatile String snapshot = "{\"state\":\"loading\",\"message\":\"Hledám MAX6 na Wi-Fi…\"}";
    private ConnectivityManager connectivity;
    private ConnectivityManager.NetworkCallback networks;
    private WebView web;
    private AlertDialog login;
    private Dialog management;
    private GeolocationPermissions.Callback geo;
    private String geoOrigin;
    private Network currentWifi;
    private Max6Client client;
    private String sessionPassword; // RAM only, tied to this verified Wi-Fi and client.
    private boolean authenticated, promptOff;
    private long lastRead;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        connectivity = (ConnectivityManager)getSystemService(CONNECTIVITY_SERVICE);
        web = new WebView(this);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setGeolocationEnabled(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        web.setWebViewClient(new MapView());
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
                if (!ORIGIN.equals(origin) || !isMap()) { callback.invoke(origin,false,false); return; }
                if (canLocate()) { callback.invoke(origin,true,false); return; }
                if (geo != null) geo.invoke(geoOrigin,false,false);
                geo = callback; geoOrigin = origin;
                requestPermissions(new String[]{Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION}, 81);
            }
        });
        setContentView(web);
        networks = new ConnectivityManager.NetworkCallback() {
            @Override public void onLost(final Network network) {
                work(new Runnable() { @Override public void run() {
                    if (!network.equals(currentWifi)) return;
                    clearDevice();
                    setState("unavailable", WIFI_HINT);
                    ui.post(new Runnable() { @Override public void run() { dismissDialogs(); } });
                } });
            }
        };
        connectivity.registerNetworkCallback(new NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build(), networks);
        web.loadUrl(MAP);
    }

    private void work(Runnable job) {
        if (closed) return;
        try { worker.execute(job); } catch (RejectedExecutionException e) { /* Activity closing. */ }
    }

    private Network wifi() {
        Network preferred=connectivity.getActiveNetwork();
        NetworkCapabilities primary=preferred==null ? null : connectivity.getNetworkCapabilities(preferred);
        if (primary!=null && primary.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
            !primary.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return preferred;
        Network result = null;
        for (Network net : connectivity.getAllNetworks()) {
            NetworkCapabilities caps = connectivity.getNetworkCapabilities(net);
            if (caps == null || !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue;
            if (result != null) return null;
            result = net;
        }
        return result;
    }

    private boolean canLocate() {
        return checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION)==PackageManager.PERMISSION_GRANTED ||
            checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)==PackageManager.PERMISSION_GRANTED;
    }
    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code == 81 && geo != null) {
            geo.invoke(geoOrigin, !closed && isMap() && canLocate(), false); geo=null; geoOrigin=null;
        }
    }
    private boolean isMap() {
        if (closed || web == null || web.getUrl() == null) return false;
        Uri page = Uri.parse(web.getUrl());
        return own(page) && "/".equals(page.getPath());
    }
    private static boolean own(Uri u) {
        return "https".equals(u.getScheme()) && "127.0.0.1".equals(u.getEncodedAuthority());
    }

    private void clearDevice() {
        if (client != null) client.discard();
        client=null; sessionPassword=null; currentWifi=null; authenticated=false; promptOff=false; lastRead=0;
    }
    private void setState(String state, String message) {
        try {
            JSONObject result = new JSONObject(); result.put("state",state); result.put("message",message);
            snapshot = result.toString();
        } catch (org.json.JSONException impossible) { throw new IllegalStateException(impossible); }
    }
    private void scheduleRead() {
        if (closed || !active || managing) return;
        synchronized (pending) { if (readPending) return; readPending=true; }
        work(new Runnable() { @Override public void run() {
            try { read(); }
            finally { synchronized (pending) { readPending=false; } }
        }});
    }

    private void read() {
        if (closed || !active || managing) return;
        Network net = wifi();
        if (net==null || !net.equals(currentWifi)) clearDevice();
        if (net==null) { setState("unavailable",WIFI_HINT); return; }
        long now = android.os.SystemClock.elapsedRealtime();
        if (now-lastRead < 750 && lastRead != 0) return;
        lastRead=now;
        try {
            if (client==null) {
                final Network bound=net;
                Max6Client candidate = new Max6Client(new Max6Client.Opener() {
                    @Override public HttpURLConnection open(URL url) throws IOException {
                        return (HttpURLConnection)bound.openConnection(url, Proxy.NO_PROXY);
                    }
                });
                if (!candidate.identify()) { candidate.discard(); setState("unavailable",WIFI_HINT); return; }
                client=candidate; currentWifi=net;
            }
            if (!authenticated) {
                if (client.isFactoryDefault()) {
                    setState("needs_credentials","Nová MAX6 vyžaduje dokončení prvního nastavení.");
                    if (pageReady && !promptOff) { promptOff=true; openManagement(true); }
                } else {
                    setState("needs_credentials","MAX6 nalezena.");
                    if (pageReady && !promptOff) { promptOff=true; showLogin(client); }
                }
                return;
            }
            JSONObject next=client.status();
            if ("needs_credentials".equals(next.optString("state"))) {
                clearDevice();
                setState("needs_credentials","Přihlášení vypršelo.");
            } else snapshot=next.toString();
        } catch (IOException ex) {
            clearDevice();
            setState("unavailable", WIFI_HINT);
        }
    }

    private void showLogin(final Max6Client verified) {
        ui.post(new Runnable() { @Override public void run() {
            if (closed || !active || !isMap() || login!=null || managing) return;
            final EditText password = new EditText(MainActivity.this);
            password.setSingleLine(true);
            password.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
            password.setHint("Heslo ze štítku nebo vaše změněné heslo");
            int gap=(int)(20*getResources().getDisplayMetrics().density);
            LinearLayout box=new LinearLayout(MainActivity.this); box.setPadding(gap,0,gap,0); box.addView(password,-1,-2);
            final AlertDialog d=new AlertDialog.Builder(MainActivity.this).setTitle("Připojit MAX6")
                .setView(box).setNegativeButton("Zavřít",null).setPositiveButton("Připojit",null).create();
            login=d;
            d.setOnDismissListener(new DialogInterface.OnDismissListener(){ @Override public void onDismiss(DialogInterface ignored){
                password.setText(""); if (login==d) login=null;
            }});
            d.show();
            d.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
            d.getButton(DialogInterface.BUTTON_POSITIVE).setOnClickListener(new View.OnClickListener() { @Override public void onClick(View ignore) {
                final String value=password.getText().toString();
                if (value.length()==0 || value.length()>512) { password.setError("Zadejte heslo této MAX6."); return; }
                password.setText(""); d.dismiss();
                work(new Runnable() { @Override public void run() {
                    if (!active) return;
                    if (verified!=client || !currentWifi.equals(wifi())) { read(); refreshView(); return; }
                    try {
                        verified.login(value);
                        sessionPassword=value;
                        authenticated=true; lastRead=0; read();
                    } catch (IOException e) {
                        if (e instanceof Max6Client.DeviceError) {
                            setState("needs_credentials", e.getMessage());
                            toast(e.getMessage());
                        } else { clearDevice(); setState("unavailable",WIFI_HINT); }
                    }
                    refreshView();
                }});
            }});
        }});
    }

    private void refreshView() {
        ui.post(new Runnable() { @Override public void run() {
            if (active && isMap()) web.evaluateJavascript("document.dispatchEvent(new Event('visibilitychange'))",null);
        }});
    }
    private void toast(final String message) {
        ui.post(new Runnable() { @Override public void run() {
            if (active && !closed) Toast.makeText(MainActivity.this,message,Toast.LENGTH_LONG).show();
        }});
    }
    // Called on the worker only. The native firmware manager has its own navigation restrictions.
    private void openManagement(final boolean factory) {
        final Network net=currentWifi;
        if (closed || managing || net==null || !net.equals(wifi()) || client==null || (!factory && !authenticated)) return;
        try {
            if (!client.identify() || client.isFactoryDefault()!=factory ||
                (!factory && "needs_credentials".equals(client.status().optString("state")))) {
                clearDevice(); setState("needs_credentials","Ověřte nové připojení k MAX6."); refreshView(); return;
            }
        } catch (IOException error) {
            clearDevice(); setState("unavailable",WIFI_HINT); refreshView(); return;
        }
        final String cookie=factory ? "" : client.firmwareCookie();
        final String password=factory ? null : sessionPassword;
        if (!factory && (cookie==null || cookie.isEmpty())) return;
        managing=true;
        ui.post(new Runnable(){ @Override public void run() {
            if (closed || !active || !isMap() || !net.equals(wifi())) { managing=false; return; }
            management=BandManager.open(MainActivity.this, net, factory, cookie, password, new Runnable() {
                @Override public void run() {
                    management=null; managing=false;
                    work(new Runnable(){ @Override public void run(){
                        if (factory) clearDevice();
                        lastRead=0; read(); refreshView();
                    }});
                }
            });
            if (management==null) managing=false;
        }});
    }
    private void action(String path) {
        if (!isMap()) return;
        final boolean loginAction="/android/login".equals(path);
        work(new Runnable(){ @Override public void run() {
            if (client==null || !currentWifi.equals(wifi())) { read(); refreshView(); return; }
            if (loginAction) {
                if (client.isFactoryDefault()) openManagement(true); else if (!authenticated) showLogin(client);
            } else openManagement(false);
        }});
    }

    private static WebResourceResponse response(int code, String mime, InputStream stream) {
        return new WebResourceResponse(mime, "UTF-8", code, code==200 ? "OK" : code==404 ? "Not Found" :
            code==501 ? "Not Implemented" : "Forbidden",
            Collections.singletonMap("Cache-Control", "no-store"), stream);
    }
    private static WebResourceResponse text(int code, String mime, String body) {
        return response(code,mime,new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)));
    }
    private static WebResourceResponse blocked() { return text(403,"text/plain",""); }

    private String pageHtml() throws IOException {
        String html;
        InputStream in=getAssets().open("map/index.html");
        try {
            ByteArrayOutputStream bytes=new ByteArrayOutputStream();
            byte[] buf=new byte[8192]; int n;
            while ((n=in.read(buf))!=-1) bytes.write(buf,0,n);
            html=new String(bytes.toByteArray(),StandardCharsets.UTF_8);
        } finally { in.close(); }
        // The packaged renderer has the same bytes and integrity attributes as the public map.
        html=html.replace("https://unpkg.com/maplibre-gl@4.1.2/dist/","/vendor/");
        String extra="<meta name=\"bts-max6-local\" content=\"1\">" +
            "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'self' 'unsafe-inline' blob:; worker-src 'self' blob:; child-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://ags.cuzk.gov.cz; connect-src 'self' https://ags.cuzk.gov.cz; font-src 'self' data:; frame-src 'self'; form-action 'none'; base-uri 'none'\">" +
            "<style>#h5-connect,#max6-pair-pc{display:none!important}</style>" +
            "<script>document.addEventListener('click',function(e){var b=e.target.closest('#max6-bands-toggle');" +
            "if(b){e.preventDefault();e.stopImmediatePropagation();location.href='/android/bands?k="+actionToken+"';}},true);</script>";
        return html.replace("<head>","<head>"+extra);
    }

    private final class MapView extends WebViewClient {
        @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri url=request.getUrl();
            if (!own(url)) {
                // Online basemaps use only the official public tile service. Other origins cannot load as documents.
                if ("https".equals(url.getScheme()) && "ags.cuzk.gov.cz".equals(url.getEncodedAuthority()) &&
                    "GET".equals(request.getMethod()) && !request.isForMainFrame()) return null;
                return blocked();
            }
            if (!"GET".equals(request.getMethod())) return blocked();
            String path=url.getEncodedPath();
            try {
                if ("/".equals(path)) {
                    if (!request.isForMainFrame()) return blocked();
                    return text(200,"text/html",pageHtml());
                }
                if (request.isForMainFrame()) return blocked();
                if ("/api/max6/status".equals(path)) {
                    scheduleRead();
                    return text(200,"application/json",snapshot);
                }
                if ("/max6/sign-in".equals(path)) {
                    // The public map's password iframe is replaced with a link into the verified native dialog.
                    String form="<!doctype html><html lang=\"cs\"><head><meta charset=\"utf-8\">" +
                        "<style>body{margin:0;font:16px system-ui}a{color:#116454}</style></head><body><main>" +
                        "<a target=\"_top\" href=\"/android/login?k="+actionToken+"\">Přihlásit k MAX6</a></main></body></html>";
                    return text(200,"text/html",form);
                }
                if ("/api/max6/band-lock".equals(path)) return text(501,"application/json",
                    "{\"message\":\"Pásma nastavíte v místní správě MAX6 přes tlačítko Nastavit pásma.\"}");
                if (path==null || !path.matches("/(?:js/[a-zA-Z0-9_-]+\\.m?js|css/[a-zA-Z0-9_-]+\\.css|vendor/maplibre-gl\\.(?:js|css)|bts-data(?:-tmobile)?\\.json)"))
                    return text(404,"text/plain","");
                String mime=path.endsWith(".css") ? "text/css" : path.endsWith(".json") ? "application/json" : "text/javascript";
                return response(200,mime,getAssets().open("map"+path));
            } catch (IOException ex) {
                return text(404,"text/plain","Soubor mapy v aplikaci není dostupný.");
            }
        }

        @Override public void onPageFinished(WebView view, String target) {
            if (!closed && own(Uri.parse(target)) && "/".equals(Uri.parse(target).getEncodedPath())) {
                pageReady=true; scheduleRead(); refreshView();
            }
        }
        // API 24+ dispatches this overload. The build also supports the API 23 SDK.
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (!request.isForMainFrame())
                return !own(request.getUrl()) || !"/max6/sign-in".equals(request.getUrl().getEncodedPath());
            return navigate(request.getUrl());
        }
        @Override public boolean shouldOverrideUrlLoading(WebView view, String target) {
            return navigate(Uri.parse(target));
        }
        private boolean navigate(Uri url) {
            if (!own(url)) return true;
            String path=url.getEncodedPath();
            if ("/".equals(path)) return false;
            if (("/android/bands".equals(path) || "/android/login".equals(path)) &&
                actionToken.equals(url.getQueryParameter("k"))) action(path);
            // Permit the map's same-origin password placeholder as a subframe on older WebView providers.
            return !"/max6/sign-in".equals(path);
        }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // External input can only bring this Activity to the front; it never selects a URL or network command.
        if (!closed) web.loadUrl(MAP);
    }
    @Override protected void onResume() {
        super.onResume(); active=true;
        if (web!=null) web.onResume();
        scheduleRead();
        refreshView();
    }
    @Override protected void onPause() {
        active=false;
        if (management!=null) management.dismiss();
        if (web!=null) web.onPause();
        super.onPause();
    }
    private void dismissDialogs() {
        if (login!=null) login.dismiss();
        if (management!=null) management.dismiss();
    }
    @Override public void onBackPressed() {
        finish();
    }
    @Override protected void onDestroy() {
        closed=true; active=false;
        connectivity.unregisterNetworkCallback(networks);
        dismissDialogs();
        if (geo!=null) { geo.invoke(geoOrigin,false,false); geo=null; }
        worker.execute(new Runnable(){ @Override public void run(){
            sessionPassword=null;
            if (client!=null) { client.close(); client=null; }
        }});
        worker.shutdown();
        web.stopLoading(); web.destroy(); web=null;
        super.onDestroy();
    }
}
