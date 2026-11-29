// Evaluated by the private firmware WebView only. A null argument checks readiness.
// The supplied label password can be submitted only on the ordinary welcome screen.
(function (labelPassword) {
    const normalize = text => text.replace(/\s+/g,' ').trim();
    const ordinary = (empty=true) => {
        if (window !== window.top || location.origin !== 'http://192.168.0.1') return null;
        const lines = (document.body?.innerText || '').split(/\r?\n/).map(normalize);
        const welcome = lines.includes('Vítejte v 5G CPE Max 6');
        const labelLogin = location.pathname==='/' && location.hash==='#/login' &&
            ['Heslo pro přihlášení k zařízení','Zapomněli jste heslo?',
             'Oznámení o ochraně soukromí ZOWEE','Časté dotazy'].every(label=>lines.includes(label));
        if ((!welcome && !labelLogin) || lines.includes('Možnosti pro vývojáře') ||
            lines.includes('Domů') || lines.includes('Upřesnit')) return null;
        const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
        const fields = Array.from(document.querySelectorAll('input[type=password]')).filter(visible);
        const buttons = Array.from(document.querySelectorAll('button,[role=button],input[type=submit]')).filter(el =>
            visible(el) && normalize(el.innerText || el.value || '') === 'Přihlásit');
        if (fields.length !== 1 || buttons.length !== 1 || fields[0].disabled || fields[0].readOnly || (empty && fields[0].value))
            return null;
        return [fields[0],buttons[0]];
    };
    const controls = ordinary();
    if (labelPassword === null) return Boolean(controls);
    if (!controls || !labelPassword) return false;
    // Verify the model in THIS firmware WebView; it may have navigated since the native check.
    (async () => {
        try {
            const response = await fetch('/api/device/basic_information', {cache:'no-store', redirect:'error'});
            if (!response.ok) return;
            const unit = new DOMParser().parseFromString(await response.text(),'application/xml');
            if (unit.querySelector('devicename')?.textContent.trim() !== 'H362-383' ||
                unit.querySelector('restore_default_status')?.textContent.trim() !== '0') return;
            const same=ordinary();
            if (!same || same[0]!==controls[0] || same[1]!==controls[1]) return;
            const input=same[0], button=same[1];
            const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
            setter.call(input,labelPassword); labelPassword='';
            input.dispatchEvent(new Event('input',{bubbles:true}));
            input.dispatchEvent(new Event('change',{bubbles:true}));
            // Let the firmware finish its own input validation before the single submit.
            const until=Date.now()+1200;
            while (button.disabled && button.isConnected && Date.now()<until)
                await new Promise(resolve=>setTimeout(resolve,50));
            const ready=ordinary(false);
            if (ready && ready[0]===input && ready[1]===button && !button.disabled) button.click();
            else if (input.isConnected) setter.call(input,'');
        } catch {} finally { labelPassword=''; }
    })();
    return true;
})
