/* tools/check-i18n.js — keeps the translations honest. Runs as part of
 * `npm run build`; exits 1 on an error.
 *
 *   error    a key used in the HTML (data-i18n*) or JS (I18n.t('…')) that is
 *            not in assets/locales/en.js
 *   error    a translation with a key en.js doesn't have (typo / stale key)
 *   error    a translation whose {placeholders} differ from the English one,
 *            or a plural ({ one, other }) translated as a plain string
 *   warning  a key a translation hasn't covered yet (English is shown there)
 *
 * Keys built at runtime ('scale.' + label, 'lang.' + name) can't be found by
 * the scan; they are checked by existing in en.js.
 */
'use strict';

var fs   = require('fs');
var path = require('path');
var vm   = require('vm');

var ROOT = path.resolve(__dirname, '..');
var LOC  = path.join(ROOT, 'assets', 'locales');

function loadLocale(file) {
    var tables = {};
    var sandbox = { I18n: { add: function (lang, t) { tables[lang] = t; } } };
    vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
    var langs = Object.keys(tables);
    if (langs.length !== 1) throw new Error(file + ': expected one I18n.add() call');
    return { lang: langs[0], table: tables[langs[0]] };
}

function walk(dir, ext, out) {
    fs.readdirSync(dir).forEach(function (n) {
        var p = path.join(dir, n);
        if (fs.statSync(p).isDirectory()) walk(p, ext, out);
        else if (p.slice(-ext.length) === ext) out.push(p);
    });
    return out;
}

function placeholders(v) {
    var s = typeof v === 'string' ? v : (v && (v.one + ' ' + v.other)) || '';
    var m = s.match(/\{\w+\}/g) || [];
    return m.filter(function (x, i) { return m.indexOf(x) === i; }).sort().join(' ');
}

var errors = 0, warnings = 0;
function err(msg)  { errors++;   console.error('  error   ' + msg); }
function warn(msg) { warnings++; console.warn('  warning ' + msg); }

var en = loadLocale(path.join(LOC, 'en.js')).table;

/* ── Keys used by the app ─────────────────────────────────────────────────── */
var used = {};
var html = ['index.html'].concat(walk(path.join(ROOT, 'pages'), '.html', []).map(function (p) {
    return path.relative(ROOT, p);
}));
html.forEach(function (f) {
    var s = fs.readFileSync(path.join(ROOT, f), 'utf8'), m;
    var re = /data-i18n(?:-html|-placeholder|-title|-aria-label)?="([^"]+)"/g;
    while ((m = re.exec(s))) used[m[1]] = f;
});
walk(path.join(ROOT, 'js'), '.js', []).forEach(function (p) {
    var s = fs.readFileSync(p, 'utf8'), m;
    var re = /I18n\.t\(\s*'([\w.]+)'\s*[,)]/g;
    while ((m = re.exec(s))) used[m[1]] = path.relative(ROOT, p);
});
Object.keys(used).forEach(function (k) {
    if (!Object.prototype.hasOwnProperty.call(en, k)) err(used[k] + ': "' + k + '" is not in en.js');
});

/* ── Each translation against English ─────────────────────────────────────── */
var enKeys = Object.keys(en);
fs.readdirSync(LOC).filter(function (n) { return /\.js$/.test(n) && n !== 'en.js'; }).forEach(function (n) {
    var loc = loadLocale(path.join(LOC, n)), t = loc.table, missing = 0;
    if (n !== loc.lang + '.js') err(n + ': registers "' + loc.lang + '" — file name and code must match');
    Object.keys(t).forEach(function (k) {
        if (!Object.prototype.hasOwnProperty.call(en, k)) { err(n + ': unknown key "' + k + '"'); return; }
        if ((typeof en[k] === 'object') !== (typeof t[k] === 'object')) {
            err(n + ': "' + k + '" must be ' + (typeof en[k] === 'object' ? '{ one, other }' : 'a string'));
        }
        if (placeholders(en[k]) !== placeholders(t[k])) {
            err(n + ': "' + k + '" placeholders [' + placeholders(t[k]) + '] ≠ English [' + placeholders(en[k]) + ']');
        }
    });
    enKeys.forEach(function (k) { if (!Object.prototype.hasOwnProperty.call(t, k)) missing++; });
    if (missing) warn(n + ': ' + missing + ' of ' + enKeys.length + ' strings untranslated (English shown)');
    else console.log('  ok      ' + n + ' (' + enKeys.length + ' strings)');
});

console.log('check-i18n: ' + Object.keys(used).length + ' keys used, ' + enKeys.length +
            ' in en.js, ' + errors + ' error(s), ' + warnings + ' warning(s)');
if (errors) process.exit(1);
