(function () {
    try {
        if (new URLSearchParams(window.location.search).get('overlay') === '1') {
            document.documentElement.classList.add('overlay-root');
        }
    } catch (_) { /* ignore */ }
})();
