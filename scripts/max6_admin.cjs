'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { ORIGIN, Max6UiError, verifyModel, runLocalBrowser, exitWithError } = require('./max6_browser.cjs');

const exact = (page, name) => page.getByText(name, { exact: true });
const devMode = 'Možnosti pro vývojáře';
const rejected = /(?:nesprávné|nesprávně|chybné) heslo|heslo je (?:nesprávné|chybné)|zbývající počet pokusů/i;

async function submitLogin(page, password, advanced) {
    const field = page.locator('input[type=password]:visible');
    await field.first().waitFor();
    await verifyModel(page, '0');
    if (await field.count() !== 1 || !await page.getByRole('button', { name: 'Přihlásit', exact: true }).isVisible()) {
        throw new Max6UiError(4);
    }
    const isAdvanced = await exact(page, devMode).first().isVisible();
    if (isAdvanced !== advanced) throw new Max6UiError(4);
    if (advanced && (!await exact(page, 'Heslo pro přihlášení k zařízení').first().isVisible() ||
        await exact(page, 'Upřesnit').first().isVisible() || await exact(page, 'Domů').first().isVisible() ||
        await exact(page, 'Vítejte v 5G CPE Max 6').first().isVisible())) throw new Max6UiError(4);
    // Pin the specific field; don't silently retry with a new field on a login redirect.
    const handle = await field.elementHandle();
    if (!handle || new URL(page.url()).origin !== ORIGIN) throw new Max6UiError(4);
    try {
        await handle.fill(password);
        await handle.press('Enter');
    } finally {
        await handle.dispose();
    }
    const next = exact(page, advanced ? 'Výběr pásma' : 'Upřesnit').first();
    const error = page.getByText(rejected).first();
    const until = Date.now() + 11000;
    while (Date.now() < until) {
        if (new URL(page.url()).origin !== ORIGIN) throw new Max6UiError(4);
        if (await error.isVisible()) throw new Max6UiError(advanced ? 6 : 3);
        if (await next.isVisible() && await field.count() === 0) return;
        await delay(100);
    }
    throw new Max6UiError(5);
}

async function dismissSignalPrompt(page) {
    if (await exact(page, 'Vyhledat optimální polohu').first().isVisible() &&
        await exact(page, 'Ignorovat').first().isVisible()) await exact(page, 'Ignorovat').first().click();
}

const modeNames = new Map([
    ['žádné uzamčení', 'none'],
    ['uzamčení pásma', 'band'],
    ['uzamčení frekvence', 'frequency'],
    ['uzamčení buňky', 'cell'],
]);

// Only interpret the value belonging to the named radio's lock-parameters row.
// The normal display repeats its selected text. An expanded list with different
// choices or a layout we don't recognize mustn't be reported as a current setting.
function selectedMode(text) {
    const rows = text.split('\n').map(s => s.trim().replace(/\s+/gu, ' ').toLocaleLowerCase('cs')).filter(Boolean);
    const label = rows.indexOf('parametry uzamčení');
    if (label < 0) return 'unknown';
    const values = new Set(rows.slice(label + 1));
    return values.size === 1 ? modeNames.get([...values][0]) || 'unknown' : 'unknown';
}

async function currentMode(page, radio) {
    const panel = page.locator('.new-program-three-' + radio + ':visible');
    if (await panel.count() !== 1) return 'unknown';
    const row = panel.locator('.commonControls:visible').filter({ has: exact(page, 'Parametry uzamčení') });
    if (await row.count() !== 1) return 'unknown';
    return selectedMode(await row.innerText());
}

async function readAdminBands(page, password, adminPassword) {
    await verifyModel(page, '0');
    await submitLogin(page, password, false);
    await dismissSignalPrompt(page);
    await exact(page, 'Upřesnit').first().click();
    await exact(page, 'Systém').first().click();
    await dismissSignalPrompt(page);
    await exact(page, 'Nastavení systému').first().click();
    await exact(page, devMode).last().click();
    await submitLogin(page, adminPassword, true);
    await exact(page, 'Výběr pásma').first().click();
    await exact(page, 'Parametry uzamčení').first().waitFor();
    await exact(page, '4G').first().waitFor();
    await exact(page, '5G').first().waitFor();
    return { lte: await currentMode(page, '4G'), nr: await currentMode(page, '5G') };
}

module.exports = { readAdminBands, selectedMode };
if (require.main === module) {
    runLocalBrowser(readAdminBands, true).then(state => console.log(JSON.stringify(state))).catch(exitWithError);
}
