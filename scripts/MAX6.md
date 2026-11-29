# MAX6 v BTSmapě

Připojte se k Wi-Fi antény nebo jejího routeru, otevřete [BTSmapu](https://jodaszed-hub.github.io/bts-mapa-v2/) a klepněte na **MAX6**. Mapa se nejdříve pokusí přečíst model antény. Pokud se prohlížeč zeptá na přístup k místní síti, povolte ho. Jakmile se zobrazí **MAX6 nalezena**, zadejte uživatelské heslo do mapy. Výchozí heslo najdete na štítku antény.

Přímé přihlášení z veřejné mapy vyžaduje, aby prohlížeč i firmware povolily komunikaci mapy s anténou. Po přihlášení mapa zobrazuje stav připojení a dostupné údaje o signálu, buňce a aktivních pásmech. Při jednoznačné shodě úplného 5G identifikátoru u zvoleného operátora označí vysílač červeně.

## Nastavení povolených pásem (band lock)

Po přímém přihlášení mapa zobrazí také režim výběru pásem pro 4G a 5G (automatický nebo uzamčený), pokud firmware povolí přihlášenému účtu jeho přečtení.

1. Pro změnu povolených pásem použijte místní čtečku s uloženým administrátorským heslem (příprava níže). Po přihlášení přes čtečku se nastavení pásem otevře automaticky. Později ho můžete znovu otevřít tlačítkem **Nastavit pásma** nebo z červeně označené BTS přes **Pásma MAX6**.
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

Na Wi-Fi zákazníka musí být z telefonu dostupná správa MAX6 na `192.168.0.1`. Pokud mapa nezíská odpověď, klepněte na **Otevřít správu MAX6**. V nové kartě ověřte, že se zobrazila MAX6, a zadejte heslo do její správy. Tam můžete pro rozšířený výběr pásem použít administrátorské heslo. Původní karta dál zobrazuje mapu a GPS.

Při zkoušce s firmwarem H362-383 správa fungovala v samostatné kartě, ale prohlížeč nedostal od antény oprávnění předat její odpověď veřejné mapě. Po změně Wi-Fi nebo oprávnění prohlížeče lze dostupnost znovu ověřit tlačítkem **Zkusit znovu**. Tlačítko **Použít místní čtečku** je pro živé údaje a ovládání přímo v mapě tehdy, když je na telefonu dostupná čtečka na `127.0.0.1:8766`. Tato adresa patří telefonu samotnému.

### Volitelné propojení pro testování na PC

Pro telefon již propojený přes autorizované ADB s počítačem, na kterém běží čtečka, je možné v terminálu počítače použít následující příkaz.

```sh
adb reverse tcp:8766 tcp:8766
```

Po přesměrování zvolte v mobilní mapě **MAX6 → Použít místní čtečku**.
