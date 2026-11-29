# Připojení MAX6 k BTSmapě

Na telefonu připojeném k Wi-Fi antény otevřete [mapu](https://jodaszed-hub.github.io/bts-mapa-v2/), klepněte na **MAX6** a otevřete správu antény. Odkaz vede na výchozí adresu `192.168.0.1`. Před zadáním hesla zkontrolujte, že se zobrazilo **5G CPE Max 6**.

## Živá měření v mapě na Linuxu

1. [Stáhněte mapu se čtečkou](https://github.com/jodaszed-hub/bts-mapa-v2/archive/refs/heads/main.zip), rozbalte ji a otevřete terminál ve složce s `index.html`. Připojte počítač do sítě MAX6. Lze použít také USB síťovou kartu.
2. Spusťte místní čtečku a nechte ji běžet.

   ```sh
   python3 scripts/max6_local.py
   ```

3. V mapě pod **MAX6** otevřete místní čtečku, případně přejděte rovnou na [místní mapu MAX6](http://127.0.0.1:8766/?max6=1). Zvolte **Připojit MAX6** a zadejte uživatelské heslo tohoto kusu. U nové antény je na štítku.

Čtečka používá Python 3.10 nebo novější a příkaz `ip` z balíčku `iproute2`. Měření probíhá na počítači připojeném k anténě. Mapa obnovuje údaje o buňce, pásmech a signálu a červeně označí BTS, pokud najde jednoznačnou shodu úplného identifikátoru 5G buňky u zvoleného operátora.

## První nastavení a rozšířený režim

Pro první nastavení nové MAX6 a čtení režimu uzamčení pásem nainstalujte jednou na tento počítač Node.js 18 nebo novější a Chrome nebo Chromium. Knihovnu průvodce nainstalujte ze složky mapy.

```sh
npm ci --prefix scripts
```

U nové antény se v přihlašovacím formuláři objeví volba **Zprovoznit novou MAX6**. Jejím potvrzením přijmete podmínky výrobce. Zadané heslo ze štítku se použije pro další běžné přihlášení.

Pro načtení režimu uzamčení 4G a 5G lze uložit společné administrátorské heslo do odemčené systémové klíčenky Linuxu. Čtečka pro tuto volbu používá Python balíček `secretstorage` (v Debianu a Ubuntu `python3-secretstorage`). Při prvním uložení si konzole vyžádá obě hesla.

```sh
python3 scripts/max6_console.py --ulozit-admin
```

V místním formuláři pak stačí zaškrtnout čtení nastavení pásem. Uživatelské heslo zadáváte zvlášť pro každý kus.
