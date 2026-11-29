'use strict';
const { existsSync } = require('node:fs');
const ORIGIN = 'http://192.168.0.1';

class Max6UiError extends Error {
    constructor(code) {
        super('Místní správa MAX6');
        this.code = code;
    }
}

async function verifyModel(page, factoryState) {
    if (new URL(page.url()).origin !== ORIGIN) throw new Max6UiError(4);
    const matches = await page.evaluate(async expected => {
        const response = await fetch('/api/device/basic_information', { redirect: 'error', cache: 'no-store' });
        if (!response.ok) return false;
        const xml = new DOMParser().parseFromString(await response.text(), 'application/xml');
        return xml.querySelector('devicename')?.textContent.trim() === 'H362-383' &&
            xml.querySelector('restore_default_status')?.textContent.trim() === expected;
    }, factoryState);
    if (!matches) throw new Max6UiError(4);
}

async function runLocalBrowser(action, needsAdmin = false) {
    let text = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
        text += chunk;
        if (text.length > 8192) throw new Max6UiError(4);
    }
    const input = JSON.parse(text);
    const { address, proxy, password, adminPassword } = input;
    if (address !== '192.168.0.1' || !/^socks5:\/\/127\.0\.0\.1:\d{1,5}$/.test(proxy) ||
        typeof password !== 'string' || !password.length ||
        (needsAdmin && (typeof adminPassword !== 'string' || !adminPassword.length))) throw new Max6UiError(4);
    let chromium;
    try {
        ({ chromium } = require('playwright-core'));
    } catch { throw new Max6UiError(2); }
    const executablePath = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', chromium.executablePath()].find(existsSync);
    if (!executablePath) throw new Max6UiError(2);
    const browser = await chromium.launch({ headless: true, executablePath, proxy: { server: proxy },
        args: ['--disable-background-networking', '--disable-component-update', '--disable-sync'] });
    try {
        const context = await browser.newContext({ locale: 'cs-CZ', serviceWorkers: 'block' });
        await context.route('**/*', route =>
            new URL(route.request().url()).origin === ORIGIN ? route.continue() : route.abort());
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        await page.goto(ORIGIN, { timeout: 15000 });
        return await action(page, password, adminPassword, input.operation);
    } finally {
        await browser.close();
    }
}

function exitWithError(error) {
    process.exitCode = error instanceof Max6UiError ? error.code : 5;
}

module.exports = { ORIGIN, Max6UiError, verifyModel, runLocalBrowser, exitWithError };
