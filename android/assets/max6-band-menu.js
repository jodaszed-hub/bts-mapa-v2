// Open the band selector in the manufacturer's authenticated Czech interface.
// The antenna handles login, consent, band selection and saving.
(function () {
    if (location.origin !== 'http://192.168.0.1' || window.__btsMapBandMenu) return;
    window.__btsMapBandMenu = true;
    const steps = ['Upřesnit', 'Systém', 'Nastavení systému', 'Možnosti pro vývojáře', 'Výběr pásma'];
    const done = new Set();
    const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    const normalize = text => String(text || '').replace(/\s+/g,' ').trim();
    const find = label => Array.from(document.querySelectorAll('a,button,span,li,div,label,p,h1,h2,h3'))
        .filter(el => visible(el) && normalize(el.innerText) === label &&
            !Array.from(el.children).some(child => visible(child) && normalize(child.innerText) === label));
    const expires = Date.now() + 300000;
    function advance() {
        if (Date.now() > expires || find('Parametry uzamčení').length) return;
        const passwordVisible = Array.from(document.querySelectorAll('input[type=password]')).some(visible);
        if (!passwordVisible) {
            const signal = find('Vyhledat optimální polohu').length && find('Ignorovat');
            if (signal && signal.length === 1 && !done.has('signal')) {
                done.add('signal');
                signal[0].click();
            } else {
                // A saved session may open directly on a later menu.
                for (let i = steps.length - 1; i >= 0; --i) {
                    const step = steps[i];
                    if (done.has(step)) break;
                    const matches = find(step);
                    if (!matches.length) continue;
                    done.add(step);
                    matches[matches.length - 1].click();
                    break;
                }
            }
        }
        setTimeout(advance, 400);
    }
    advance();
})();
