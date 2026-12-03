/* ==========================================================================
   高价值配件页面 · 内联 SVG 图标
   目的：不依赖 Bootstrap Icons CDN，弱网 / 离线本地测试时图标也能正常显示。
   用法：本文件自动把页面中的 <i class="bi bi-xxx"></i> 替换为内联 SVG，
        未识别的图标保持原样。图标为 24×24 线性风格，跟随 currentColor。
   ========================================================================== */
(function (global) {
    'use strict';

    var ICONS = {
        'shield-check': '<path d="M12 3l7 3v5c0 4.4-2.9 7.6-7 9-4.1-1.4-7-4.6-7-9V6l7-3z"/><path d="M8.6 11.8l2.3 2.3 4.5-4.5"/>',
        'shield-lock': '<path d="M12 3l7 3v5c0 4.4-2.9 7.6-7 9-4.1-1.4-7-4.6-7-9V6l7-3z"/><rect x="9.2" y="11.2" width="5.6" height="4.6" rx="1"/><path d="M10.4 11.2V9.8a1.6 1.6 0 013.2 0v1.4"/>',
        'truck': '<path d="M3 16.5V7h11v9.5"/><path d="M14 10.5h3.6l3.4 3.2v2.8h-7"/><circle cx="7" cy="18" r="1.8"/><circle cx="17.5" cy="18" r="1.8"/>',
        'truck-front': '<rect x="3.5" y="5.5" width="17" height="11" rx="1.8"/><path d="M5.5 9.5h13"/><path d="M7 16.5v2M17 16.5v2"/><path d="M6.5 12.5h2M15.5 12.5h2"/>',
        'search': '<circle cx="10.8" cy="10.8" r="6.8"/><path d="M15.8 15.8L21 21"/>',
        'download': '<path d="M12 3.5v11.5"/><path d="M7.5 10.5L12 15l4.5-4.5"/><path d="M4 20h16"/>',
        'plus-lg': '<path d="M12 5v14M5 12h14"/>',
        'plus-square': '<rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/><path d="M12 8v8M8 12h8"/>',
        'x-lg': '<path d="M6 6l12 12M18 6L6 18"/>',
        'link-45deg': '<path d="M10.5 13.5l3-3"/><path d="M8.8 15.2l-1.4 1.4a3.4 3.4 0 01-4.8-4.8l3.2-3.2a3.4 3.4 0 014.8 0"/><path d="M15.2 8.8l1.4-1.4a3.4 3.4 0 014.8 4.8l-3.2 3.2a3.4 3.4 0 01-4.8 0"/>',
        'clipboard-check': '<rect x="5" y="4.5" width="14" height="16" rx="2"/><path d="M9 4.5V3h6v1.5"/><path d="M8.5 12.5l2.2 2.2 4.4-4.4"/>',
        'circle-square': '<rect x="3.5" y="3.5" width="17" height="17" rx="2"/><circle cx="9" cy="9" r="2.4"/><circle cx="15" cy="15" r="2.4"/><path d="M13 7h2M17 9v2"/>',
        'clock-history': '<circle cx="12" cy="12" r="8"/><path d="M12 7.5V12l3 2"/><path d="M4.5 8.5H2.8V6.8"/>',
        'hourglass-split': '<path d="M7 3.5h10M7 20.5h10"/><path d="M8 3.5v3.2c0 1.4.7 2.5 2 3.5l2 1.8 2-1.8c1.3-1 2-2.1 2-3.5V3.5"/><path d="M8 20.5v-3.2c0-1.4.7-2.5 2-3.5l2-1.8 2 1.8c1.3 1 2 2.1 2 3.5v3.2"/>',
        'check2-circle': '<circle cx="12" cy="12" r="8.5"/><path d="M8 12.2l2.6 2.6 5.2-5.2"/>',
        'info-circle': '<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.2"/><circle cx="12" cy="7.8" r=".8" fill="currentColor" stroke="none"/>',
        'arrow-left': '<path d="M20 12H4"/><path d="M10 6l-6 6 6 6"/>',
        'arrow-right': '<path d="M4 12h16"/><path d="M14 6l6 6-6 6"/>',
        'arrow-up': '<path d="M12 20V4"/><path d="M6 10l6-6 6 6"/>',
        'house': '<path d="M3.5 10.5L12 3.5l8.5 7"/><path d="M5.5 9.5V20h13V9.5"/><path d="M10 20v-5h4v5"/>',
        'exclamation-circle': '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v5.2"/><circle cx="12" cy="16.4" r=".9" fill="currentColor" stroke="none"/>',
        'exclamation-triangle': '<path d="M12 3.8L21 20H3L12 3.8z"/><path d="M12 9v5"/><circle cx="12" cy="17.1" r=".9" fill="currentColor" stroke="none"/>',
        'question-lg': '<circle cx="12" cy="12" r="8.5"/><path d="M9.6 9.2a2.5 2.5 0 114.1 2c-.9.7-1.7 1.2-1.7 2.4"/><circle cx="12" cy="16.8" r=".9" fill="currentColor" stroke="none"/>',
        'lock': '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V8a4 4 0 018 0v2.5"/>',
        'hand-index-thumb': '<path d="M9.5 11.5V6.8a1.6 1.6 0 013.2 0v3.9"/><path d="M12.7 10.7V5.8a1.6 1.6 0 013.2 0v5.4"/><path d="M15.9 11.2V8.4a1.5 1.5 0 013 0v6.1c0 3.4-2.1 5.7-5.4 5.7h-1.6c-2 0-3.5-1-4.7-2.6l-2.7-3.7a1.6 1.6 0 012.4-2.1l2.6 2.1"/>',
        'battery-charging': '<rect x="2.5" y="7.5" width="16" height="9" rx="2"/><path d="M21 10.5v3"/><path d="M10.5 9.5L8 13h3l-1 2.5 3.5-4h-2.5l.5-2z" fill="currentColor" stroke="none"/>',
        'lightning-charge': '<path d="M13.5 2.5L5 13.5h5.5L10.5 21.5 19 10.5h-5.5l0-8z"/>',
        'circle': '<circle cx="12" cy="12" r="8"/>',
        'flask': '<path d="M9 3.5h6"/><path d="M10 3.5v5.2L4.8 18a2 2 0 001.7 3h11a2 2 0 001.7-3L14 8.7V3.5"/><path d="M7 15h10"/>',
        'arrow-counterclockwise': '<path d="M4 9.5V4.5M4 9.5h5"/><path d="M4.8 9.2A8 8 0 1112 20a8 8 0 01-6.8-3.8"/>'
    };

    function iconName(el) {
        var cls = ' ' + (el.getAttribute('class') || '') + ' ';
        var m = cls.match(/\sbi-([a-z0-9-]+)\s/);
        return m ? m[1] : '';
    }

    function svgFor(name) {
        var paths = ICONS[name];
        if (!paths) return '';
        return '<svg class="bi hv-svg-icon" viewBox="0 0 24 24" width="1em" height="1em" ' +
            'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" ' +
            'stroke-linejoin="round" aria-hidden="true" focusable="false">' + paths + '</svg>';
    }

    function replaceIn(root) {
        if (!root || (root.nodeType !== 1 && root.nodeType !== 9 && root.nodeType !== 11)) return;

        var list = [];
        if (root.nodeType === 1 && root.matches && root.matches('i.bi')) {
            list = [root];
        } else if (root.querySelectorAll) {
            list = Array.prototype.slice.call(root.querySelectorAll('i.bi'));
        }

        list.forEach(function (el) {
            var name = iconName(el);
            var html = svgFor(name);
            if (!html) return;

            var tmp = document.createElement('span');
            tmp.innerHTML = html;
            var svg = tmp.firstChild;
            if (!svg) return;

            if (el.getAttribute('style')) svg.setAttribute('style', el.getAttribute('style'));
            if (el.getAttribute('title')) svg.setAttribute('title', el.getAttribute('title'));
            if (el.getAttribute('aria-label')) svg.setAttribute('aria-label', el.getAttribute('aria-label'));

            if (el.parentNode) el.parentNode.replaceChild(svg, el);
        });
    }

    var observer = null;

    function start() {
        replaceIn(document);
        if (observer || !document.body) return;
        observer = new MutationObserver(function (mutations) {
            mutations.forEach(function (m) {
                Array.prototype.forEach.call(m.addedNodes, function (node) {
                    if (node.nodeType === 1) replaceIn(node);
                });
            });
        });
        observer.observe(document.body, { childList: true, subtree: true });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }

    global.HVIcons = { icons: ICONS, replace: replaceIn };
})(window);
