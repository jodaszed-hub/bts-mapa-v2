package cz.btsmapa.reader;

import android.app.Activity;
import android.app.Dialog;
import android.content.Context;
import android.content.DialogInterface;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import org.json.JSONObject;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.Proxy;
import java.net.URL;
import java.net.URLConnection;

/** Display the verified antenna's own settings without bridging privileged API calls into its page. */
final class BandManager {
    private static final String HOME = "http://192.168.0.1/";
    private BandManager() {}

    static boolean isFirmware(Uri url) {
        return url != null && "http".equals(url.getScheme()) && "192.168.0.1".equals(url.getHost())
            && (url.getPort() == -1 || url.getPort() == 80) && url.getUserInfo() == null;
    }

    private static String script(Activity owner, String filename) throws java.io.IOException {
        InputStream in = owner.getAssets().open(filename);
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] data = new byte[2048];
            int count;
            while ((count = in.read(data)) != -1) out.write(data, 0, count);
            return out.toString("UTF-8");
        } finally { in.close(); }
    }

    private static WebResourceResponse blocked() {
        return new WebResourceResponse("text/plain", "UTF-8", new ByteArrayInputStream(new byte[0]));
    }

    static Dialog open(final Activity owner, final Network wifi, final boolean factory,
                       final String sessionCookie, final String sessionPassword, final Runnable onReturn) {
        final Dialog dialog = new Dialog(owner);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        final LinearLayout layout = new LinearLayout(owner);
        layout.setOrientation(LinearLayout.VERTICAL);
        final TextView message = new TextView(owner);
        message.setPadding(16,12,16,8);
        message.setText("Ověřuji připojenou MAX6…");
        final WebView web = new WebView(owner);
        final Button back = new Button(owner);
        back.setText("Zpět na mapu");
        back.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View v) { dialog.dismiss(); }
        });
        layout.addView(message);
        layout.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
        layout.addView(back);
        dialog.setContentView(layout);
        final WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        // Use the same firmware desktop layout as the tested Linux reader; WebView scales it to the screen.
        settings.setUserAgentString("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36");
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setSupportZoom(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSaveFormData(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        final ConnectivityManager cm = (ConnectivityManager)owner.getSystemService(Context.CONNECTIVITY_SERVICE);
        final Handler handler = new Handler(Looper.getMainLooper());
        final String[] pendingPassword = {factory ? null : sessionPassword};
        final long[] start = {0};
        final Runnable fillOrdinary = new Runnable() {
            @Override public void run() {
                if (pendingPassword[0]==null || !dialog.isShowing() || !wifi.equals(cm.getBoundNetworkForProcess()) ||
                    web.getUrl()==null || !isFirmware(Uri.parse(web.getUrl()))) return;
                if (android.os.SystemClock.elapsedRealtime()-start[0]>18000) { pendingPassword[0]=null; return; }
                final Runnable again=this;
                try {
                    final String check=script(owner, "max6-band-login.js");
                    web.evaluateJavascript(check+"(null)",new ValueCallback<String>(){
                        @Override public void onReceiveValue(String result) {
                            if (pendingPassword[0]==null || !dialog.isShowing() || !wifi.equals(cm.getBoundNetworkForProcess()) ||
                                web.getUrl()==null || !isFirmware(Uri.parse(web.getUrl()))) return;
                            if (!"true".equals(result)) { handler.postDelayed(again,350); return; }
                            String value=pendingPassword[0]; pendingPassword[0]=null;
                            web.evaluateJavascript(check+"("+JSONObject.quote(value)+")",null);
                        }
                    });
                } catch (java.io.IOException e) { pendingPassword[0]=null; }
            }
        };
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return !isFirmware(Uri.parse(url));
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                return isFirmware(req.getUrl()) ? null : blocked();
            }
            @Override public void onPageFinished(WebView view, String url) {
                if (!factory && isFirmware(Uri.parse(url)) && dialog.isShowing()) {
                    try {
                        view.evaluateJavascript(script(owner,"max6-band-menu.js"), null);
                        if (pendingPassword[0]!=null) {
                            handler.removeCallbacks(fillOrdinary);
                            if (start[0]==0) start[0]=android.os.SystemClock.elapsedRealtime();
                            handler.post(fillOrdinary);
                        }
                    }
                    catch (java.io.IOException e) { message.setText("Ve správě otevřete Výběr pásma."); }
                }
            }
        });
        final Network previous = cm.getBoundNetworkForProcess();
        final boolean[] changed = {false};
        final CookieManager jar = CookieManager.getInstance();
        jar.setAcceptThirdPartyCookies(web, false);
        dialog.setOnDismissListener(new DialogInterface.OnDismissListener() {
            @Override public void onDismiss(DialogInterface ignored) {
                handler.removeCallbacks(fillOrdinary); pendingPassword[0]=null;
                web.stopLoading();
                web.setWebViewClient(new WebViewClient());
                layout.removeView(web);
                web.destroy();
                jar.setCookie(HOME, "SessionID=; Path=/; Max-Age=0; HttpOnly");
                if (changed[0] && wifi.equals(cm.getBoundNetworkForProcess())) cm.bindProcessToNetwork(previous);
                onReturn.run();
            }
        });
        dialog.show();
        dialog.getWindow().setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
        if (wifi == null) {
            message.setText("Připojte se k Wi-Fi s anténou MAX6.");
            return dialog;
        }
        if (!wifi.equals(previous)) {
            if (!cm.bindProcessToNetwork(wifi)) {
                message.setText("Připojení přes vybranou Wi-Fi už není dostupné.");
                return dialog;
            }
            changed[0] = true;
        }
        new Thread(new Runnable() {
            @Override public void run() {
                boolean ok = false;
                try {
                    Max6Client check = new Max6Client(new Max6Client.Opener() {
                        @Override public URLConnection open(URL url) throws java.io.IOException {
                            return wifi.openConnection(url, Proxy.NO_PROXY);
                        }
                    });
                    ok = check.identify();
                    check.discard();
                } catch (Exception e) { /* The message below handles an unreachable or different device. */ }
                final boolean verified = ok;
                owner.runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (!dialog.isShowing()) return;
                        if (!verified || !wifi.equals(cm.getBoundNetworkForProcess())) {
                            message.setText("Na této Wi-Fi se nepodařilo ověřit MAX6.");
                            return;
                        }
                        message.setText(factory ? "Dokončete první nastavení MAX6. Poté se vraťte na mapu."
                            : "Povolená pásma MAX6. Pokud si anténa vyžádá administrátorské heslo, zadejte ho do jejího formuláře.");
                        final String cookie = !factory && sessionCookie != null
                            && sessionCookie.matches("SessionID=[A-Za-z0-9_+=./-]{1,512}")
                            ? sessionCookie + "; Path=/; HttpOnly" : "SessionID=; Path=/; Max-Age=0; HttpOnly";
                        jar.setCookie(HOME, cookie, new ValueCallback<Boolean>() {
                            @Override public void onReceiveValue(Boolean ignored) {
                                if (dialog.isShowing() && wifi.equals(cm.getBoundNetworkForProcess())) web.loadUrl(HOME);
                            }
                        });
                    }
                });
            }
        }, "MAX6-overeni-spravy").start();
        return dialog;
    }
}
