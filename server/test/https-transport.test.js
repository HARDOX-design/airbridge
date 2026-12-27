const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const tls = require('node:tls');

const { ensureSelfSignedCert } = require('../security');

describe('HTTPS transport tuning (TLS 1.3, session resumption, keep-alive)', () => {
  it('configures TLS 1.3, TLS 1.2 minimum, sessionTimeout, and tuned TCP socket options in server/index.js and serverLifecycle.js', () => {
    const serverIndex = fs.readFileSync(
      path.resolve(__dirname, '../index.js'),
      'utf8',
    );
    const lifecycleSrc = fs.readFileSync(
      path.resolve(__dirname, '../lib/serverLifecycle.js'),
      'utf8',
    );

    for (const [label, src] of [
      ['server/index.js', serverIndex],
      ['server/lib/serverLifecycle.js', lifecycleSrc],
    ]) {
      assert.match(
        src,
        /minVersion:\s*'TLSv1\.2'/,
        `${label} should set minVersion: 'TLSv1.2'`,
      );
      assert.match(
        src,
        /maxVersion:\s*'TLSv1\.3'/,
        `${label} should set maxVersion: 'TLSv1.3'`,
      );
      assert.match(
        src,
        /sessionTimeout:\s*300/,
        `${label} should set sessionTimeout: 300`,
      );
      assert.match(
        src,
        /highWaterMark:\s*2\s*\*\s*1024\s*\*\s*1024/,
        `${label} should configure 2 MiB socket highWaterMark`,
      );
      assert.match(
        src,
        /keepAlive:\s*true/,
        `${label} should enable TCP keepAlive`,
      );
      assert.match(
        src,
        /noDelay:\s*true/,
        `${label} should enable TCP_NODELAY`,
      );
    }
  });

  it('negotiates TLS 1.3 over https.createServer with tuned options and supports session resumption', async () => {
    const creds = ensureSelfSignedCert(['127.0.0.1']);
    assert.ok(creds && creds.key && creds.cert, 'expected self-signed cert');

    const srv = https.createServer(
      {
        ...creds,
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.3',
        sessionTimeout: 300,
        highWaterMark: 2 * 1024 * 1024,
        noDelay: true,
        keepAlive: true,
        keepAliveInitialDelay: 60000,
      },
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      },
    );
    srv.keepAliveTimeout = 300000;

    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address();

    try {
      const firstHandshake = await new Promise((resolve, reject) => {
        let session = null;
        const sock = tls.connect(
          {
            host: '127.0.0.1',
            port,
            ca: creds.cert,
            rejectUnauthorized: true,
            minVersion: 'TLSv1.2',
            maxVersion: 'TLSv1.3',
          },
          () => {
            const protocol = sock.getProtocol();
            sock.once('session', (sess) => {
              session = sess;
              sock.end();
              resolve({ protocol, session });
            });
            // Trigger server NewSessionTicket if not already flushed
            sock.write(
              'GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
            );
          },
        );
        sock.once('error', reject);
        sock.once('close', () => {
          if (!session) {
            resolve({ protocol: sock.getProtocol(), session: null });
          }
        });
      });

      assert.equal(firstHandshake.protocol, 'TLSv1.3');
      assert.ok(
        Buffer.isBuffer(firstHandshake.session) &&
          firstHandshake.session.length > 0,
        'expected TLS 1.3 session ticket for resumption',
      );

      const resumed = await new Promise((resolve, reject) => {
        const sock = tls.connect(
          {
            host: '127.0.0.1',
            port,
            ca: creds.cert,
            rejectUnauthorized: true,
            session: firstHandshake.session,
          },
          () => {
            const isReused = sock.isSessionReused();
            const protocol = sock.getProtocol();
            sock.end();
            resolve({ isReused, protocol });
          },
        );
        sock.once('error', reject);
      });

      assert.equal(resumed.protocol, 'TLSv1.3');
      assert.equal(resumed.isReused, true);
    } finally {
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});
