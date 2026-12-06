/* tools/stage-app.js — copies only what the TV runs into build/app/.
 *
 * ares-package does not read .packageignore, so packaging the repo root used
 * to ship node_modules (Babel, ~27 MB), the .git history (~6 MB) and the
 * unbuilt sources to the TV: a ~35 MB install for a ~2 MB app. CI now packages
 * this staged folder instead:
 *
 *     node tools/stage-app.js && ares-package --no-minify build/app --outdir output
 *
 * Allow-list, not deny-list: a new runtime file has to be added here, but a
 * stray dev file can never leak into the package again.
 */
'use strict';

var fs   = require('fs');
var path = require('path');

var ROOT = path.resolve(__dirname, '..');
var OUT  = path.join(ROOT, 'build', 'app');

var FILES = ['appinfo.json', 'icon.png', 'icon_large.png', 'index.html'];
var DIRS  = ['pages', 'dist', 'config'];
/* assets/ also holds the CSS sources; the pages load dist/css, so only the
   scripts are runtime files (boot.js, hls.min.js, qrcode.js). */
var ASSET_RE = /\.js$/i;

function copyDir(src, dst, filter) {
    fs.mkdirSync(dst, { recursive: true });
    fs.readdirSync(src).forEach(function (name) {
        var s = path.join(src, name), d = path.join(dst, name);
        if (fs.statSync(s).isDirectory()) copyDir(s, d, filter);
        else if (!filter || filter(name)) fs.copyFileSync(s, d);
    });
}

function size(dir) {
    return fs.readdirSync(dir).reduce(function (t, name) {
        var p = path.join(dir, name), st = fs.statSync(p);
        return t + (st.isDirectory() ? size(p) : st.size);
    }, 0);
}

fs.rmSync(path.join(ROOT, 'build'), { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
FILES.forEach(function (f) { fs.copyFileSync(path.join(ROOT, f), path.join(OUT, f)); });
DIRS.forEach(function (d) { copyDir(path.join(ROOT, d), path.join(OUT, d)); });
copyDir(path.join(ROOT, 'assets'), path.join(OUT, 'assets'), function (n) { return ASSET_RE.test(n); });

console.log('stage-app: build/app (' + (size(OUT) / 1024).toFixed(0) + ' KB)');
