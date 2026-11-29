'use strict';

// First start uses the same Czech wizard that is served by the O₂ H362-383.
const { ORIGIN, Max6UiError, verifyModel, runLocalBrowser, exitWithError } = require('./max6_browser.cjs');
const { setTimeout: delay } = require('node:timers/promises');

const labels = {
    login: 'Vítejte v 5G CPE Max 6',
    privacy: 'Oznámení o ochraně soukromí na zařízeních pro mobilní širokopásmové připojení',
    agreement: 'Smlouva s uživatelem',
    password: 'Nastavit heslo pro přihlášení k zařízení',
};

async function visible(locator) {
    const matches = await locator.all();
    return (await Promise.all(matches.map(el => el.isVisible()))).some(Boolean);
}

const button = (page, name) => page.getByRole('button', { name, exact: true });

async function currentStage(page) {
    if (new URL(page.url()).origin !== ORIGIN) throw new Max6UiError(4);
    const text = name => visible(page.getByText(name, { exact: true }));
    if (await text(labels.password) && await visible(button(page, 'Dokončit'))) return 'password';
    if (await text(labels.agreement) && await visible(button(page, 'Souhlasím'))) return 'agreement';
    if (await text(labels.privacy) && await visible(button(page, 'Další'))) return 'privacy';
    if (await text(labels.login) && await visible(button(page, 'Přihlásit'))) return 'login';
    if (await text('Domů') && await text('Upřesnit')) return 'home';
    return '';
}

// The known screens offer only their primary action and a global accessibility
// switch. A new input can change the meaning of consent on another firmware.
async function checkFields(page, expectedPasswords) {
    const fields = await page.locator('input:visible, select:visible, textarea:visible, [role=switch]:visible, [role=checkbox]:visible, [role=radio]:visible').evaluateAll(elements =>
        elements.filter(e => {
            const row = e.closest('.el-switch')?.parentElement;
            return !row || !/Režim usnadnění/i.test(row.innerText) || row.innerText.trim().length > 65;
        }).map(e => e.tagName === 'INPUT' ? e.type : e.getAttribute('role') || e.tagName));
    if (fields.length !== expectedPasswords || fields.some(type => type !== 'password')) throw new Max6UiError(4);
}

async function runWizard(page, password) {
    await verifyModel(page, '1');

    let previous = '';
    const order = ['login', 'privacy', 'agreement', 'password', 'home'];
    let deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
        const stage = await currentStage(page);
        if (!stage || stage === previous) {
            if (previous === 'login' && await visible(page.getByText(/(?:nesprávné|nesprávně|chybné) heslo|heslo je nesprávné|zbývající počet pokusů/i))) throw new Max6UiError(3);
            await delay(150);
            continue;
        }
        // Some units have already recorded acceptance before the previous
        // session ended. Continue only on a known screen after our own login.
        if (!previous && stage !== 'login') throw new Max6UiError(4);
        if (stage === 'home') {
            if (previous !== 'password') throw new Max6UiError(4);
            return;
        }
        if (order.indexOf(stage) <= order.indexOf(previous)) throw new Max6UiError(4);
        if (stage === 'login' || stage === 'password') {
            await checkFields(page, 1);
            const input = page.locator('input[type=password]:visible');
            if (await input.count() !== 1 || new URL(page.url()).origin !== ORIGIN) throw new Max6UiError(4);
            await input.fill(password);
        } else {
            await checkFields(page, 0);
        }
        const primary = button(page, { login: 'Přihlásit', privacy: 'Další', agreement: 'Souhlasím', password: 'Dokončit' }[stage]);
        if (await primary.count() !== 1) throw new Max6UiError(4);
        await primary.click({ timeout: 4000 });
        previous = stage;
        deadline = Date.now() + 12000;
    }
    throw new Max6UiError(4);
}

module.exports = { runWizard };
if (require.main === module) runLocalBrowser(runWizard).catch(exitWithError);
