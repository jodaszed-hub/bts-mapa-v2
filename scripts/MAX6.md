# MAX6 v BTSmapě

Na počítači se spuštěnou čtečkou otevřete [BTSmapu](https://jodaszed-hub.github.io/bts-mapa-v2/) a klikněte na **MAX6**. Pokud se prohlížeč zeptá na přístup k místní síti, povolte ho. Mapa otevře panel, kam zadáte uživatelské heslo připojené antény. U nového kusu je na štítku. Při dalším otevření panelu se použije běžící relace čtečky. Po restartu čtečky nebo výměně antény se přihlásíte znovu.

Mapa průběžně ukazuje připojená pásma, signál a údaje, které anténa hlásí o buňce. Při jednoznačné shodě úplného 5G identifikátoru u zvoleného operátora označí vysílač červeně.

## Nastavení povolených pásem (band lock)

1. V panelu **MAX6** klikněte na **Nastavit pásma**, případně vyberte červeně označenou BTS a klepněte na **Pásma MAX6**. Otevře se aktuální nastavení z antény.
2. Vyberte **4G LTE** nebo **5G NR**. V režimu **Vlastní pásma** zaškrtněte pásma, která chcete povolit. Nabídku určuje firmware připojené MAX6. Režim **Automaticky** zase ponechá výběr anténě.
3. Klikněte na **Použít změnu**. Internet může na chvíli vypadnout. Potvrzení v mapě se objeví po opětovném načtení nastavení obou sítí z antény. Při ztrátě spojení zvolte **Načíst znovu**, abyste zjistili skutečný stav.

Povolený výběr platí i při přechodu na jinou BTS. Aktuálně používané frekvence uvidíte v **Podrobnostech měření**. Anténa s pokročilým zámkem kanálu, buňky nebo role nosné zobrazuje nastavení pouze pro čtení.

## Příprava počítače s Linuxem

1. [Stáhněte projekt](https://github.com/jodaszed-hub/bts-mapa-v2/archive/refs/heads/main.zip), rozbalte ho a otevřete terminál ve složce s `index.html`. Připojte PC k síti MAX6 na výchozí adrese `192.168.0.1`. Funguje také připojení přes USB síťovou kartu.
2. Pro čtečku potřebujete Python 3.10 nebo novější a příkaz `ip` (balíček `iproute2`). Pro první nastavení a band lock potřebujete také Node.js 18 nebo novější, Chrome nebo Chromium a knihovnu pro ovládání správy MAX6. Nainstalujte ji jednou.

   ```sh
   npm ci --prefix scripts
   ```

3. Pro band lock uložte společné administrátorské heslo jednou do odemčené klíčenky svého uživatelského účtu. Příkaz si při ověření vyžádá také uživatelské heslo připojené antény. Čtečka používá balíček `secretstorage` (na Debianu a Ubuntu `python3-secretstorage`).

   ```sh
   python3 scripts/max6_console.py --ulozit-admin
   ```

4. Spusťte čtečku a nechte ji běžet, dokud pracujete s anténou.

   ```sh
   python3 scripts/max6_local.py
   ```

Mapu s připojením můžete otevřít také přímo na [místní adrese čtečky](http://127.0.0.1:8766/?max6=1). U nové antény vás formulář navíc požádá o potvrzení **Zprovoznit novou MAX6**. Tím přijmete podmínky výrobce a průvodce použije zadané heslo ze štítku pro další běžné přihlášení.

## Telefon s Androidem přes Wi-Fi počítače

1. Připojte telefon k hotspotu počítače, na kterém běží čtečka a který má přístup k MAX6.
2. Na počítači otevřete **MAX6 → Připojit telefon přes Wi-Fi**. Telefonem naskenujte QR kód z obrazovky počítače a odkaz otevřete v Chromu. Pokud se Chrome zeptá na přístup k místní síti, povolte ho.
3. Mapa na telefonu použije běžící spojení čtečky. Pokud je potřeba přihlášení, zobrazí se pole pro heslo ze štítku. V nabídce **Nastavit pásma** najdete stejný výběr 4G a 5G jako na počítači. Mapa i GPS zůstávají na veřejné HTTPS adrese.

QR kód uděluje přístup k měření a změně povolených pásem. Snímejte ho vlastním telefonem. Spárování přežije obnovení téže karty. Volba **Odpojit telefon** ho z karty odstraní.

### První spuštění hotspotu na počítači

Spusťte běžnou čtečku podle návodu výše. Pro mobilní propojení je na Linuxu potřeba také `python3-cryptography` a `libqrencode4` (názvy balíčků v Debianu a Ubuntu). Ve druhém terminálu spusťte službu s názvem Wi-Fi rozhraní a adresou, kterou na něm má počítač. Pro hotspot `BTS-H5-test` vypadá příkaz takto.

```sh
python3 scripts/max6_hotspot.py --interface wlo1 --address 10.42.31.1
```

Čtečka pro telefon přijímá šifrované požadavky pouze přes zvolené rozhraní na TCP portu 8767. Párovací stránka na portu 8768 se otevírá pouze na počítači. Pokud má hotspot firewall, povolte příchozí TCP 8767 pouze z jeho místní podsítě na jeho adrese. Telefon, který má izolovaný přístup pouze k internetu, musí nejprve získat místní přístup k počítači.

### Alternativa přes USB

Pokud je již v Androidu autorizované ladění přes ADB, připojte telefon k počítači s čtečkou a při jediném připojeném telefonu spusťte následující příkaz.

```sh
adb reverse tcp:8766 tcp:8766
```

V telefonu otevřete [místní mapu s MAX6](http://127.0.0.1:8766/?max6=1). Přesměrování může být nutné po odpojení kabelu zopakovat.
