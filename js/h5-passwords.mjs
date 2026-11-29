// Chrome keeps the password in its password manager. The map remembers only
// which account to request when the user chooses H5 on the current Wi-Fi.
export function createH5PasswordManager(browser = globalThis) {
    const manager = browser.navigator?.credentials;
    const supported = Boolean(browser.isSecureContext && typeof browser.PasswordCredential === 'function'
        && typeof manager?.get === 'function' && typeof manager?.store === 'function');
    const key = address => 'bts-mapa-v2:h5:account:' + address;
    const retryKey = address => 'bts-mapa-v2:h5:update-password:' + address;
    const validName = name => typeof name === 'string' && name.length > 0 && name.length <= 128 && name === name.trim();

    function remembered(address) {
        try {
            const name = browser.localStorage.getItem(key(address));
            return validName(name) ? name : '';
        } catch {
            return '';
        }
    }

    // A missing entry also covers installations that saved the password in
    // Chrome before the map recorded a user name. An empty entry is an opt-out.
    function enabled(address) {
        if (!supported) return false;
        try { return browser.localStorage.getItem(key(address)) !== ''; }
        catch { return true; }
    }

    function setEnabled(address, useManager) {
        try {
            if (useManager) browser.localStorage.removeItem(key(address));
            else browser.localStorage.setItem(key(address), '');
            browser.localStorage.removeItem(retryKey(address));
            return true;
        } catch { return false; }
    }

    function needsPassword(address) {
        try { return browser.localStorage.getItem(retryKey(address)) === '1'; }
        catch { return false; }
    }

    function rejectSaved(address) {
        try { browser.localStorage.setItem(retryKey(address), '1'); }
        catch { /* The current form still falls back to manual entry. */ }
    }

    function remember(address, username) {
        if (!supported || !validName(username)) return false;
        try {
            browser.localStorage.setItem(key(address), username);
            browser.localStorage.removeItem(retryKey(address));
            return true;
        } catch {
            return false;
        }
    }

    async function get(username, signal) {
        if (!supported || !validName(username)) return null;
        try {
            const entry = await manager.get({ password: true, mediation: 'optional', ...(signal && { signal }) });
            if (entry?.type !== 'password' || entry.id !== username ||
                typeof entry.password !== 'string' || !entry.password || entry.password.length > 512) return null;
            return { username: entry.id, password: entry.password };
        } catch {
            return null;
        }
    }

    async function save(address, username, password, isCurrent = () => true) {
        if (!supported || !validName(username) || typeof password !== 'string' || !password || password.length > 512) return false;
        try {
            const entry = new browser.PasswordCredential({ id: username, password, name: 'Anténa H5 · ' + username });
            await manager.store(entry);
            if (!isCurrent()) return false;
            remember(address, username);
            return true;
        } catch {
            return false;
        }
    }

    return { supported, enabled, setEnabled, needsPassword, rejectSaved, remembered, remember, get, save };
}
