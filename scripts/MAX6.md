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

## Telefon v zákaznické síti

Připojte telefon k Wi-Fi zákazníka, otevřete [BTSmapu](https://jodaszed-hub.github.io/bts-mapa-v2/) a klepněte na **MAX6 → Otevřít správu MAX6**. Prohlížeč otevře výchozí adresu antény `192.168.0.1` v samostatné kartě. Až uvidíte přihlašovací obrazovku MAX6, zadejte heslo konkrétní antény. U nového kusu je na štítku. Rozšířená nastavení včetně výběru povolených pásem mohou vyžádat také administrátorské heslo.

Mapa a GPS fungují v původní kartě. Pro automatické zobrazení buňky a připojených pásem v mapě je potřeba dostupná místní čtečka. Pokud máte na telefonu již dostupnou čtečku na `127.0.0.1:8766`, klepněte na **Živé údaje v mapě → Vyhledat místní čtečku**. Odkaz do správy antény otevře samostatné rozhraní výrobce. Údaje z této karty se do mapy nepřenášejí.

### Volitelné propojení pro testování na PC

Pro telefon již propojený přes autorizované ADB s počítačem, na kterém běží čtečka, je možné v terminálu počítače použít následující příkaz.

```sh
adb reverse tcp:8766 tcp:8766
```

Po přesměrování zvolte v mobilní mapě **MAX6 → Živé údaje v mapě → Vyhledat místní čtečku**.
