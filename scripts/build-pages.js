/**
 * Builds standalone docs/index.html for GitHub Pages directly from src/ templates.
 * Serves the complete clinic UI without Google's cross-origin iframe so any user,
 * any Google email, and Chrome Incognito can access the app seamlessly.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');

const rootDir = path.join(__dirname, '..');
const srcDir = path.join(rootDir, 'src');
const docsDir = path.join(rootDir, 'docs');

let parentCommit = '';
let parentShort = '';
try {
  parentCommit = execSync('git rev-parse HEAD', { cwd: rootDir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  parentShort = execSync('git rev-parse --short HEAD', { cwd: rootDir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
} catch (e) {}

const buildId = 'v-' + Date.now().toString(36);
const builtAt = new Date().toISOString();
const buildMeta = {
  app: 'vindhy-clinic',
  buildId: buildId,
  builtAt: builtAt,
  parentCommit: parentCommit,
  parentShort: parentShort
};

const indexRaw = fs.readFileSync(path.join(srcDir, 'Index.html'), 'utf8');
const stylesRaw = fs.readFileSync(path.join(srcDir, 'Styles.html'), 'utf8');
const brandAssetsRaw = fs.existsSync(path.join(srcDir, 'BrandAssets.html'))
  ? fs.readFileSync(path.join(srcDir, 'BrandAssets.html'), 'utf8')
  : '';
const componentsRaw = fs.readFileSync(path.join(srcDir, 'Components.html'), 'utf8');
const jsRaw = fs.readFileSync(path.join(srcDir, 'JavaScript.html'), 'utf8');

const pwaHeadTags = [
  '  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">',
  '  <meta name="theme-color" content="#FFFFFF">',
  '  <meta name="mobile-web-app-capable" content="yes">',
  '  <meta name="apple-mobile-web-app-capable" content="yes">',
  '  <meta name="apple-mobile-web-app-status-bar-style" content="default">',
  '  <meta name="apple-mobile-web-app-title" content="Vindhy">',
  '  <link rel="manifest" href="./manifest.json">',
  '  <link rel="icon" href="./favicon.ico" sizes="any">',
  '  <link rel="icon" type="image/png" sizes="32x32" href="./favicon-32.png">',
  '  <link rel="icon" type="image/png" sizes="16x16" href="./favicon-16.png">',
  '  <link rel="icon" type="image/png" sizes="192x192" href="./icon-192.png">',
  '  <link rel="apple-touch-icon" sizes="180x180" href="./apple-touch-icon.png">'
].join('\n');

const swBootScript = `
<script>
  window.__VINDHY_BUILD__ = ${JSON.stringify(buildMeta)};
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).then(function (reg) {
      if (!reg) return;
      reg.addEventListener('updatefound', function () {
        var nw = reg.installing;
        if (!nw) return;
        nw.addEventListener('statechange', function () {
          if (nw.state === 'installed' && navigator.serviceWorker.controller && window.App && window.App.onSwUpdateDetected) {
            window.App.onSwUpdateDetected();
          }
        });
      });
      if (reg.waiting && window.App && window.App.onSwUpdateDetected) {
        window.App.onSwUpdateDetected();
      }
      if (reg.update) reg.update();
    }).catch(function () {});
  }
</script>
</body>`;

let html = indexRaw
  .replace('<?= appName ?> — <?= clinicName ?>', 'Vindhy — VINDHY PHYSIOTHERAPY AND REHAB CENTER')
  .replace('<?= appName ?>', 'Vindhy')
  .replace('<?= clinicName ?>', 'VINDHY PHYSIOTHERAPY AND REHAB CENTER')
  .replace('<?= clinicTagline ?>', 'MOVE BETTER • FEEL BETTER • LIVE BETTER')
  .replace('<meta charset="UTF-8">', '<meta charset="UTF-8">\n' + pwaHeadTags)
  .replace("<?!= include('Styles'); ?>", stylesRaw)
  .replace("<?!= include('BrandAssets'); ?>", brandAssetsRaw)
  .replace("<?!= include('Components'); ?>", componentsRaw)
  .replace("<?!= include('JavaScript'); ?>", jsRaw)
  .replace('</body>', swBootScript);

fs.writeFileSync(path.join(docsDir, 'index.html'), html, 'utf8');
fs.writeFileSync(path.join(docsDir, 'version.json'), JSON.stringify(buildMeta, null, 2) + '\n', 'utf8');

const swPath = path.join(docsDir, 'sw.js');
if (fs.existsSync(swPath)) {
  const swText = fs.readFileSync(swPath, 'utf8')
    .replace(/const CACHE_NAME = 'vindhy-pwa-shell-[^']+';/, "const CACHE_NAME = 'vindhy-pwa-shell-" + buildId + "';");
  fs.writeFileSync(swPath, swText, 'utf8');
}

// Also output to repo root + .nojekyll so GitHub Pages on root (/) works without manual settings change
const pwaAssets = ['index.html', 'version.json', 'manifest.json', 'sw.js', 'favicon.ico', 'favicon-16.png', 'favicon-32.png', 'apple-touch-icon.png', 'icon-192.png', 'icon-512.png'];
for (const asset of pwaAssets) {
  fs.copyFileSync(path.join(docsDir, asset), path.join(rootDir, asset));
}
if (fs.existsSync(path.join(docsDir, 'wish', 'index.html'))) {
  fs.mkdirSync(path.join(docsDir, 'w'), { recursive: true });
  fs.copyFileSync(path.join(docsDir, 'wish', 'index.html'), path.join(docsDir, 'w', 'index.html'));
  fs.mkdirSync(path.join(rootDir, 'wish'), { recursive: true });
  fs.copyFileSync(path.join(docsDir, 'wish', 'index.html'), path.join(rootDir, 'wish', 'index.html'));
  fs.mkdirSync(path.join(rootDir, 'w'), { recursive: true });
  fs.copyFileSync(path.join(docsDir, 'wish', 'index.html'), path.join(rootDir, 'w', 'index.html'));
}
if (fs.existsSync(path.join(docsDir, 'assets'))) {
  fs.mkdirSync(path.join(rootDir, 'assets'), { recursive: true });
  for (const fname of fs.readdirSync(path.join(docsDir, 'assets'))) {
    const srcFile = path.join(docsDir, 'assets', fname);
    if (fs.statSync(srcFile).isFile()) {
      fs.copyFileSync(srcFile, path.join(rootDir, 'assets', fname));
    }
  }
}
fs.writeFileSync(path.join(rootDir, '.nojekyll'), '', 'utf8');

console.log('Built docs/index.html & root PWA files (' + html.length + ' bytes)');
