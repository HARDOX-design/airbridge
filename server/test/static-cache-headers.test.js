const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'airbridge-static-cache-headers-'),
);
const publicDir = path.join(tmpDir, 'public');
const assetsDir = path.join(publicDir, 'assets');
fs.mkdirSync(assetsDir, { recursive: true });

fs.writeFileSync(
  path.join(publicDir, 'index.html'),
  '<!doctype html><html><head><title>AirBridge</title></head><body>ok</body></html>\n',
);
fs.writeFileSync(path.join(publicDir, 'sw.js'), '// service worker\n');
fs.writeFileSync(path.join(publicDir, 'boot.js'), '// boot script\n');
fs.writeFileSync(
  path.join(publicDir, 'manifest.webmanifest'),
  '{"name":"AirBridge"}\n',
);
fs.writeFileSync(
  path.join(assetsDir, 'index-Ab12Cd34.js'),
  'console.log("hashed-js");\n',
);
fs.writeFileSync(
  path.join(assetsDir, 'index-Ef56Gh78.css'),
  'body { color: #000; }\n',
);

process.env.AIRBRIDGE_DATA_DIR = path.join(tmpDir, 'data');
process.env.AIRBRIDGE_UPLOADS_DIR = path.join(tmpDir, 'uploads');
process.env.AIRBRIDGE_PUBLIC_DIR = publicDir;
process.env.DISABLE_HTTPS = '1';
process.env.AUTO_OPEN = 'false';

const { server } = require('../index');

describe('Express static asset Cache-Control headers', () => {
  let baseUrl = '';
  let serverPort = 0;

  before(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    serverPort = port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function rawGet(reqPath, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = http.get(
        { host: '127.0.0.1', port: serverPort, path: reqPath, headers },
        (res) => {
          res.resume();
          res.on('end', () =>
            resolve({ status: res.statusCode, headers: res.headers }),
          );
        },
      );
      req.on('error', reject);
    });
  }

  it('serves content-hashed /assets/* bundles with immutable 1-year Cache-Control', async () => {
    for (const assetPath of [
      '/assets/index-Ab12Cd34.js',
      '/assets/index-Ef56Gh78.css',
    ]) {
      const res = await fetch(`${baseUrl}${assetPath}`);
      assert.equal(res.status, 200, `${assetPath} should return 200`);
      assert.equal(
        res.headers.get('cache-control'),
        'public, max-age=31536000, immutable',
        `${assetPath} must emit immutable Cache-Control header`,
      );
    }
  });

  it('serves entrypoints and SPA fallback routes with Cache-Control: no-cache and supports revalidation', async () => {
    for (const route of [
      '/',
      '/index.html',
      '/sw.js',
      '/boot.js',
      '/manifest.webmanifest',
      '/room/demo-route',
    ]) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200, `${route} should return 200`);
      assert.equal(
        res.headers.get('cache-control'),
        'no-cache',
        `${route} must emit Cache-Control: no-cache`,
      );

      const etag = res.headers.get('etag');
      assert.ok(etag, `${route} should include an ETag for revalidation`);

      const revalidated = await rawGet(route, { 'If-None-Match': etag });
      assert.equal(
        revalidated.status,
        304,
        `${route} should revalidate with 304 Not Modified when ETag matches`,
      );
      assert.equal(
        revalidated.headers['cache-control'],
        'no-cache',
        `${route} 304 response must preserve Cache-Control: no-cache`,
      );
    }
  });

  it('preserves device identity cookie middleware and /sw-download/ 404 fallback', async () => {
    const rootRes = await fetch(`${baseUrl}/`);
    const setCookie = rootRes.headers.get('set-cookie') || '';
    assert.ok(
      setCookie.includes('airbridge_device='),
      'device identity cookie middleware must run before static serving',
    );

    const swDownloadRes = await fetch(`${baseUrl}/sw-download/missing-stream`);
    assert.equal(swDownloadRes.status, 404);
  });
});
