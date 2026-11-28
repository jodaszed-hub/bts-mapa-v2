// Accept a click while the map and its modules are still downloading.
(() => {
    function earlyPanel(open) {
        const button = document.getElementById('h5-connect');
        const panel = document.getElementById('h5-panel');
        if (!button || !panel) return;
        button.dataset.earlyH5 = open ? 'open' : 'closed';
        button.setAttribute('aria-expanded', String(open));
        panel.hidden = !open;
        (open ? panel : button).focus({ preventScroll: true });
    }
    function onClick(event) {
        if (event.target.closest?.('#h5-connect')) earlyPanel(true);
        if (event.target.closest?.('#h5-close')) earlyPanel(false);
    }
    function onKey(event) {
        if (event.key === 'Escape' && document.getElementById('h5-connect')?.dataset.earlyH5 === 'open') earlyPanel(false);
    }
    document.addEventListener('click', onClick);
    document.addEventListener('keydown', onKey);
    document.addEventListener('bts-h5-ready', () => {
        document.removeEventListener('click', onClick);
        document.removeEventListener('keydown', onKey);
    }, { once: true });
})();
