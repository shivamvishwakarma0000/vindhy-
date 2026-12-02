/**
 * Local QA Preview Server (for testing the UI & backend workflows locally before Apps Script deploy).
 * Does NOT modify src/ production files; renders src/Index.html with a local google.script.run bridge
 * connected to the in-memory GAS runtime (tests/gas-mock.js).
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { createGasTestEnv } = require('../tests/gas-mock');

const PORT = process.env.PORT || 3030;
const SRC_DIR = path.join(__dirname, '..', 'src');

// Boot clean in-memory GAS backend with empty database (no fake patient records)
const env = createGasTestEnv({ autoConnect: true, runSetup: true });

function renderIndexHtml() {
  let html = fs.readFileSync(path.join(SRC_DIR, 'Index.html'), 'utf8');
  html = html
    .replace(/<\?=\s*appName\s*\?>/g, env.CONFIG.APP_NAME)
    .replace(/<\?=\s*clinicName\s*\?>/g, env.CONFIG.CLINIC_NAME)
    .replace(/<\?=\s*clinicTagline\s*\?>/g, env.CONFIG.CLINIC_TAGLINE);

  html = html.replace(/<\?!=\s*include\(['"]([^'"]+)['"]\);\s*\?>/g, (_, name) => {
    const filePath = path.join(SRC_DIR, `${name}.html`);
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  });

  // Inject local google.script.run bridge right before </head>
  const bridge = `
<script>
(function () {
  function makeRunner(onSuccess, onFailure) {
    return new Proxy({}, {
      get: function (_, fnName) {
        if (fnName === 'withSuccessHandler') {
          return function (cb) { return makeRunner(cb, onFailure); };
        }
        if (fnName === 'withFailureHandler') {
          return function (cb) { return makeRunner(onSuccess, cb); };
        }
        return function () {
          var args = Array.prototype.slice.call(arguments);
          fetch('/__rpc', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fnName: fnName, args: args })
          })
          .then(function (r) { return r.json(); })
          .then(function (payload) {
            if (payload.transportError) {
              if (onFailure) onFailure(new Error(payload.transportError));
            } else if (onSuccess) {
              onSuccess(payload.result);
            }
          })
          .catch(function (err) {
            if (onFailure) onFailure(err);
          });
        };
      }
    });
  }
  window.google = window.google || {};
  window.google.script = { run: makeRunner(null, null) };
})();
</script>
`;
  return html.replace('</head>', bridge + '\n</head>');
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url.startsWith('/?'))) {
    const html = renderIndexHtml();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  if (req.method === 'POST' && req.url === '/__rpc') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { fnName, args } = JSON.parse(body || '{}');
        if (typeof env[fnName] !== 'function' || !fnName.startsWith('api')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ transportError: 'Unknown API endpoint: ' + fnName }));
          return;
        }
        const result = env[fnName].apply(null, args || []);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ transportError: err.message || 'Local preview RPC error' }));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Vindhy Clinic Management local test preview running at http://127.0.0.1:${PORT}`);
  console.log('Note: Local preview uses an in-memory test spreadsheet (data resets on restart).');
  console.log('Press Ctrl+C to stop.');
});
