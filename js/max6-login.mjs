// The local reader serves a script-free password form. Its parent reacts only
// to completion, without copying the password into the map's application state.
export function mountMax6Login(container, onConnected, onBusy = () => {}) {
    if (!document.querySelector('meta[name="bts-max6-local"][content="1"]') ||
        location.hostname !== '127.0.0.1') return () => {};

    const frame = document.createElement('iframe');
    frame.title = 'Přihlášení k připojené MAX6';
    frame.style.cssText = 'display:block;width:100%;height:112px;border:0';
    frame.src = '/max6/sign-in';
    let observer;
    let busy = false;
    let active = true;
    let retry;
    function setBusy(next) {
        if (next === busy) return;
        busy = next;
        onBusy(next);
    }
    frame.addEventListener('load', () => {
        if (!active) return;
        observer?.disconnect();
        const doc = frame.contentDocument;
        if (doc?.URL === 'about:blank') return;
        if (!doc || doc.URL !== frame.src || !doc.querySelector('main,meta[name="bts-max6-signed-in"]')) {
            setBusy(false);
            retry = document.createElement('button');
            retry.type = 'button';
            retry.textContent = 'Načíst přihlášení znovu';
            retry.addEventListener('click', () => {
                frame.src = '/max6/sign-in';
                container.replaceChildren(frame);
            }, { once: true });
            container.replaceChildren(retry);
            return;
        }
        if (doc.querySelector('meta[name="bts-max6-signed-in"][content="1"]')) {
            // The panel removes this frame and polls immediately.
            onConnected();
            return;
        }
        const content = doc.querySelector('main');
        if (content) {
            const size = () => { frame.style.height = Math.ceil(content.getBoundingClientRect().height + 2) + 'px'; };
            size();
            observer = new ResizeObserver(size);
            observer.observe(content);
        }
        doc.querySelector('form')?.addEventListener('submit', event => {
            if (busy) { event.preventDefault(); return; }
            const submit = event.currentTarget.querySelector('button[type=submit]');
            submit.disabled = true;
            submit.textContent = 'Připojuji…';
            setBusy(true);
        });
        setBusy(false);
    });
    container.replaceChildren(frame);
    return () => {
        active = false;
        observer?.disconnect();
        retry?.remove();
        frame.remove();
    };
}
