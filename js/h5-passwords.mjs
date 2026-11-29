// Chrome keeps the password in its password manager. The map remembers only
// which account to request when the user chooses H5 on the current Wi-Fi.
export function createH5PasswordManager(browser = globalThis) {
    const manager = browser.navigator?.credentials;
    const supported = Boolean(browser.isSecureContext && typeof browser.PasswordCredential === 'function'
        && typeof manager?.get === 'function' && typeof manager?.store === 'function');
    const key = address => 'bts-mapa-v2:h5:account:' + address;
    const validName = name => typeof name === 'string' && name.length > 0 && name.length <= 128 && name === name.trim();

    function remembered(address) {
        try {
            const name = browser.localStorage.getItem(key(address));
            return validName(name) ? name : '';
        } catch {
            return '';
        }
    }

    function remember(address, username) {
        if (!supported || !validName(username)) return false;
        try {
            browser.localStorage.setItem(key(address), username);
            return true;
        } catch {
            return false;
        }
    }

    function forget(address) {
        try {
            browser.localStorage.removeItem(key(address));
        } catch {
            // Storage is unavailable, so there is no preference we can use.
        }
    }

    async function get(username) {
        if (!supported || !validName(username)) return null;
        try {
            const entry = await manager.get({ password: true, mediation: 'optional' });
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
            return isCurrent() && remember(address, username);
        } catch {
            return false;
        }
    }

    return { supported, remembered, remember, forget, get, save };
}
