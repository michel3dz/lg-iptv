/* i18n.js — interface language and translated strings.
 *
 * Plain ES5 in assets/ (like boot.js) so it is ready before any page script
 * runs and before the first paint of translated markup.
 *
 * ── String format ────────────────────────────────────────────────────────────
 *   Dictionaries live in assets/locales/<lang>.js and call I18n.add(lang, {...}).
 *   en.js is the source of truth: every key exists there, other languages may
 *   lag behind and fall back to English per key, never to a blank.
 *
 *   Keys are "area.name" — the area is the page or module that owns the text:
 *       'vod.play'            : 'Play'
 *   Placeholders are {name}, filled from the vars object:
 *       'cache.cleared'       : 'Cleared {n} cached lists.'
 *       I18n.t('cache.cleared', { n: 3 })
 *   Plurals are an object with one / other, picked by vars.n:
 *       'livetv.channels'     : { one: '{n} channel', other: '{n} channels' }
 *   A string may contain HTML only when it is used through data-i18n-html.
 *
 *   tools/check-i18n.js fails the build when a key is used but not in en.js,
 *   or when a translation drops or invents a {placeholder}.
 *
 * ── Markup ───────────────────────────────────────────────────────────────────
 *   <h2 data-i18n="vod.cast">Cast</h2>             text (icons inside are kept)
 *   <p data-i18n-html="settings.no_profiles_yet">  innerHTML
 *   <input data-i18n-placeholder="...">  data-i18n-title  data-i18n-aria-label
 *   The English text stays in the HTML, so a page still reads correctly if
 *   this file fails to load.
 *
 * ── Language ─────────────────────────────────────────────────────────────────
 *   Settings → Display → Language. "auto" (default) follows the TV's own menu
 *   language: webOS exposes it as PalmSystem.locale / webOSSystem.locale, and
 *   navigator.language carries the same tag. A variant falls back to its base
 *   language (pt-PT → pt-BR, es-MX → es); anything unsupported is English.
 */
(function () {
    'use strict';

    var KEY = 'iptv_lang';
    /* To add a language: copy assets/locales/en.js to <code>.js, translate the
       values, and add it here. Names are written in their own language. */
    var SUPPORTED = [
        { code: 'en',    name: 'English' },
        { code: 'es',    name: 'Español' },
        { code: 'pt-BR', name: 'Português (Brasil)' },
        { code: 'tr',    name: 'Türkçe' },
        { code: 'ru',    name: 'Русский' },
        { code: 'hi',    name: 'हिन्दी' }
    ];
    /* A TV language with no exact match falls back to its base language
       (es-MX → es, pt-PT → pt-BR); anything else is English. */
    var BASE_LANG = { en: 'en', es: 'es', pt: 'pt-BR', tr: 'tr', ru: 'ru', hi: 'hi' };
    var dicts = {};
    var has = function (o, k) { return Object.prototype.hasOwnProperty.call(o, k); };

    function add(lang, table) {
        var d = dicts[lang] || (dicts[lang] = {});
        for (var k in table) if (has(table, k)) d[k] = table[k];
    }

    /* The TV's menu language as a BCP-47-ish tag ("pt-BR", "en-US", "pt_BR"). */
    function tvLocale() {
        var tag = '';
        try {
            var sys = window.webOSSystem || window.PalmSystem;
            if (sys && sys.locale) tag = String(sys.locale);
        } catch (e) {}
        if (!tag) tag = navigator.language || navigator.userLanguage || '';
        if (!tag && navigator.languages && navigator.languages.length) tag = navigator.languages[0];
        return tag;
    }

    function match(tag) {
        tag = String(tag || '').replace('_', '-').toLowerCase();
        for (var i = 0; i < SUPPORTED.length; i++) {
            if (SUPPORTED[i].code.toLowerCase() === tag) return SUPPORTED[i].code;
        }
        return BASE_LANG[tag.split('-')[0]] || 'en';
    }

    function preference() {
        var v;
        try { v = localStorage.getItem(KEY); } catch (e) { v = null; }
        return v && v !== 'auto' ? match(v) : 'auto';
    }

    function setPreference(v) {
        try {
            if (!v || v === 'auto') localStorage.removeItem(KEY);
            else localStorage.setItem(KEY, match(v));
        } catch (e) {}
    }

    var pref = preference();
    var lang = pref === 'auto' ? match(tvLocale()) : pref;
    try { document.documentElement.lang = lang; } catch (e) {}

    /* Load only the active language's file. en.js is always loaded by the page
       (it is the fallback for any key a translation lacks). document.write
       from a blocking <head> script inserts a blocking script right after this
       one, so the strings exist before any page script runs. */
    if (lang !== 'en') {
        var scripts = document.getElementsByTagName('script');
        var me = (document.currentScript || scripts[scripts.length - 1]).src || '';
        var dir = me.replace(/i18n\.js(\?.*)?$/, '') + 'locales/';
        document.write('<script src="' + dir + lang + '.js"><\/script>');
    }

    function lookup(l, key) {
        var d = dicts[l];
        return d && has(d, key) ? d[key] : null;
    }

    function format(s, vars) {
        if (s && typeof s === 'object') {
            s = (vars && Number(vars.n) === 1) ? s.one : s.other;
        }
        s = String(s);
        if (!vars) return s;
        return s.replace(/\{(\w+)\}/g, function (m, k) {
            return has(vars, k) && vars[k] != null ? String(vars[k]) : m;
        });
    }

    /* t('area.name', { var: value }) → translated string. An unknown key
       returns the key itself, which is loud on screen and caught by the check
       script long before that. */
    function t(key, vars) {
        var s = lookup(lang, key);
        if (s == null) s = lookup('en', key);
        if (s == null) return key;
        return format(s, vars);
    }

    /* Replace an element's own text but keep child elements (icons). */
    function setText(el, txt) {
        var target = null, n = el.firstChild;
        for (; n; n = n.nextSibling) {
            if (n.nodeType === 3 && /\S/.test(n.nodeValue)) { target = n; break; }
        }
        if (!target) { if (!el.children.length) el.textContent = txt; return; }
        var m = /^(\s*)[\s\S]*?(\s*)$/.exec(target.nodeValue);
        target.nodeValue = m[1] + txt + m[2];
    }

    var ATTRS = ['placeholder', 'title', 'aria-label'];

    /* Translate the markup under root (default: the whole document). English
       is the language of the markup, so there is nothing to do for it. */
    function apply(root) {
        root = root || document;
        if (lang === 'en' || !root.querySelectorAll) return;
        var els, i, k, s;
        els = root.querySelectorAll('[data-i18n]');
        for (i = 0; i < els.length; i++) {
            s = lookup(lang, els[i].getAttribute('data-i18n'));
            if (s != null) setText(els[i], format(s));
        }
        els = root.querySelectorAll('[data-i18n-html]');
        for (i = 0; i < els.length; i++) {
            s = lookup(lang, els[i].getAttribute('data-i18n-html'));
            if (s != null) els[i].innerHTML = format(s);
        }
        for (k = 0; k < ATTRS.length; k++) {
            els = root.querySelectorAll('[data-i18n-' + ATTRS[k] + ']');
            for (i = 0; i < els.length; i++) {
                s = lookup(lang, els[i].getAttribute('data-i18n-' + ATTRS[k]));
                if (s != null) els[i].setAttribute(ATTRS[k], format(s));
            }
        }
    }

    window.I18n = {
        KEY: KEY, SUPPORTED: SUPPORTED,
        lang: lang, preference: preference, setPreference: setPreference,
        tvLocale: tvLocale, match: match,
        add: add, t: t, apply: apply, has: function (key) { return lookup('en', key) != null; }
    };
}());
