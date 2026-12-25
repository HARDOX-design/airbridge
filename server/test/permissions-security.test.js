const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const { spawn, execFileSync } = require('child_process');

const SERVER_DIR = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(SERVER_DIR, '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function runIsolatedNode(code, env) {
  const script = `process.umask(0o022);\n${code}`;
  return execFileSync(process.execPath, ['-e', script], {
    cwd: SERVER_DIR,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 20000,
  });
}

describe('TLS, Temp Chunk, and Service Log Permission Hardening', () => {
  it('enforces 0o700 on ~/.airbridge_ssl and 0o600 on key.pem under umask 0022 (create and reload)', () => {
    const sandbox = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-tls-perm-'),
    );
    const homeDir = path.join(sandbox, 'home');
    const tmpDir = path.join(sandbox, 'tmp');
    const dataDir = path.join(sandbox, 'appdata');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
      const out = runIsolatedNode(
        `
        const fs = require('fs');
        const path = require('path');
        const { ensureSelfSignedCert } = require('./index');

        const creds1 = ensureSelfSignedCert(['127.0.0.1']);
        if (!creds1 || !creds1.key || !creds1.cert) {
          throw new Error('Failed to generate self-signed cert');
        }

        const sslDir = path.join(process.env.HOME, '.airbridge_ssl');
        const keyPath = path.join(sslDir, 'key.pem');
        const initialSslMode = fs.lstatSync(sslDir).mode & 0o777;
        const initialKeyMode = fs.lstatSync(keyPath).mode & 0o777;

        // Simulate legacy permissive modes and ensure reload tightens them
        if (process.platform !== 'win32') {
          fs.chmodSync(sslDir, 0o755);
          fs.chmodSync(keyPath, 0o644);
        }

        const creds2 = ensureSelfSignedCert(['127.0.0.1']);
        if (!creds2 || !creds2.key || !creds2.cert) {
          throw new Error('Failed to reload self-signed cert');
        }

        const reloadedSslMode = fs.lstatSync(sslDir).mode & 0o777;
        const reloadedKeyMode = fs.lstatSync(keyPath).mode & 0o777;

        console.log(JSON.stringify({
          initialSslMode,
          initialKeyMode,
          reloadedSslMode,
          reloadedKeyMode,
        }));
        `,
        {
          HOME: homeDir,
          TMPDIR: tmpDir,
          AIRBRIDGE_DATA_DIR: dataDir,
          AIRBRIDGE_UPLOADS_DIR: path.join(sandbox, 'uploads'),
        },
      );

      const lines = out.trim().split('\n');
      const result = JSON.parse(lines[lines.length - 1]);

      if (process.platform !== 'win32') {
        assert.equal(result.initialSslMode & 0o077, 0);
        assert.equal(result.initialSslMode, 0o700);
        assert.equal(result.initialKeyMode & 0o077, 0);
        assert.equal(result.initialKeyMode, 0o600);
        assert.equal(result.reloadedSslMode & 0o077, 0);
        assert.equal(result.reloadedSslMode, 0o700);
        assert.equal(result.reloadedKeyMode & 0o077, 0);
        assert.equal(result.reloadedKeyMode, 0o600);
      }
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('stores chunks in private app data dir with 0o700 and uses lstatSync without following symlinks', () => {
    const sandbox = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-chunk-perm-'),
    );
    const homeDir = path.join(sandbox, 'home');
    const tmpDir = path.join(sandbox, 'tmp');
    const dataDir = path.join(sandbox, 'appdata');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
      const out = runIsolatedNode(
        `
        (async () => {
          const fs = require('fs');
          const path = require('path');
          const { CHUNKS_TEMP_DIR, cleanupAbandonedChunks } = require('./lib/chunkReaper');
          const { getAppDataDir } = require('./lib/stateStore');

          await cleanupAbandonedChunks();
          const createdMode = fs.lstatSync(CHUNKS_TEMP_DIR).mode & 0o777;

          // Loosen permissions and ensure cleanup tightens back to 0o700
          if (process.platform !== 'win32') {
            fs.chmodSync(CHUNKS_TEMP_DIR, 0o755);
          }

          // Create an old target file outside CHUNKS_TEMP_DIR and a fresh symlink inside it.
          // With lstat, the symlink's own mtime is fresh so it is NOT unlinked;
          // with stat it would follow the symlink to the old target's mtime.
          const outsideTarget = path.join(process.env.TMPDIR, 'outside-target.txt');
          fs.writeFileSync(outsideTarget, 'keep-me');
          const threeHoursAgo = (Date.now() - 3 * 60 * 60 * 1000) / 1000;
          fs.utimesSync(outsideTarget, threeHoursAgo, threeHoursAgo);

          const symlinkPath = path.join(CHUNKS_TEMP_DIR, 'fresh_link.tmp');
          fs.symlinkSync(outsideTarget, symlinkPath);

          const { cleaned } = await cleanupAbandonedChunks(CHUNKS_TEMP_DIR, 2 * 60 * 60 * 1000);
          const tightenedMode = fs.lstatSync(CHUNKS_TEMP_DIR).mode & 0o777;

          console.log(JSON.stringify({
            chunksDir: CHUNKS_TEMP_DIR,
            expectedDir: path.join(getAppDataDir(), 'chunks'),
            sharedTmpExists: fs.existsSync(path.join(process.env.TMPDIR, 'airbridge_chunks')),
            createdMode,
            tightenedMode,
            cleaned,
            symlinkExists: fs.lstatSync(symlinkPath).isSymbolicLink(),
            outsideTargetExists: fs.existsSync(outsideTarget),
          }));
        })().catch((err) => {
          console.error(err);
          process.exit(1);
        });
        `,
        {
          HOME: homeDir,
          TMPDIR: tmpDir,
          AIRBRIDGE_DATA_DIR: dataDir,
        },
      );

      const lines = out.trim().split('\n');
      const result = JSON.parse(lines[lines.length - 1]);

      assert.equal(result.chunksDir, result.expectedDir);
      assert.equal(result.sharedTmpExists, false);
      assert.equal(result.cleaned, 0);
      assert.equal(result.symlinkExists, true);
      assert.equal(result.outsideTargetExists, true);

      if (process.platform !== 'win32') {
        assert.equal(result.createdMode & 0o077, 0);
        assert.equal(result.createdMode, 0o700);
        assert.equal(result.tightenedMode & 0o077, 0);
        assert.equal(result.tightenedMode, 0o700);
      }
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('starts server under umask 0022 with isolated HOME/TMPDIR and enforces private TLS and chunk paths', async () => {
    const sandbox = fs.mkdtempSync(
      path.join(os.tmpdir(), 'airbridge-server-perm-'),
    );
    const homeDir = path.join(sandbox, 'home');
    const tmpDir = path.join(sandbox, 'tmp');
    const xdgConfig = path.join(homeDir, '.config');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    const httpPort = await getFreePort();
    const httpsPort = await getFreePort();
    const prevUmask =
      process.platform !== 'win32' ? process.umask(0o022) : null;

    const serverChild = spawn(
      process.execPath,
      [path.join(SERVER_DIR, 'index.js')],
      {
        cwd: SERVER_DIR,
        env: {
          ...process.env,
          HOME: homeDir,
          TMPDIR: tmpDir,
          XDG_CONFIG_HOME: xdgConfig,
          AIRBRIDGE_DATA_DIR: path.join(sandbox, 'appdata'),
          AIRBRIDGE_UPLOADS_DIR: path.join(sandbox, 'uploads'),
          PORT: String(httpPort),
          HTTPS_PORT: String(httpsPort),
          AUTO_OPEN: 'false',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    if (prevUmask !== null) {
      process.umask(prevUmask);
    }

    try {
      await new Promise((resolve, reject) => {
        let output = '';
        const timer = setTimeout(() => {
          reject(new Error(`Server did not start in time. Output:\n${output}`));
        }, 15000);

        const onData = (chunk) => {
          output += chunk.toString();
          if (
            output.includes('AirBridge: Multi-Device LAN') ||
            output.includes('Secure HTTPS URL')
          ) {
            clearTimeout(timer);
            resolve();
          }
        };

        serverChild.stdout.on('data', onData);
        serverChild.stderr.on('data', onData);
        serverChild.on('exit', (code) => {
          clearTimeout(timer);
          reject(
            new Error(
              `Server exited early with code ${code}. Output:\n${output}`,
            ),
          );
        });
      });

      const sslDir = path.join(homeDir, '.airbridge_ssl');
      const keyPath = path.join(sslDir, 'key.pem');
      const chunksDir = path.join(sandbox, 'appdata', 'chunks');
      const sharedTmpExists = fs.existsSync(
        path.join(tmpDir, 'airbridge_chunks'),
      );

      assert.equal(fs.existsSync(sslDir), true);
      assert.equal(fs.existsSync(keyPath), true);
      assert.equal(fs.existsSync(chunksDir), true);
      assert.equal(sharedTmpExists, false);

      if (process.platform !== 'win32') {
        const sslMode = fs.lstatSync(sslDir).mode & 0o777;
        const keyMode = fs.lstatSync(keyPath).mode & 0o777;
        const chunksMode = fs.lstatSync(chunksDir).mode & 0o777;
        assert.equal(sslMode & 0o077, 0);
        assert.equal(sslMode, 0o700);
        assert.equal(keyMode & 0o077, 0);
        assert.equal(keyMode, 0o600);
        assert.equal(chunksMode & 0o077, 0);
        assert.equal(chunksMode, 0o700);
      }
    } finally {
      serverChild.kill('SIGTERM');
      await new Promise((resolve) => serverChild.once('exit', resolve));
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('configures macOS service scripts and autostart module to log inside private Library/Logs/AirBridge', () => {
    const autostartModule = fs.readFileSync(
      path.join(REPO_ROOT, 'bin', 'lib', 'autostart.js'),
      'utf8',
    );
    const installScript = fs.readFileSync(
      path.join(REPO_ROOT, 'install-service.sh'),
      'utf8',
    );
    const appLauncher = fs.readFileSync(
      path.join(REPO_ROOT, 'AirBridge.app', 'Contents', 'MacOS', 'AirBridge'),
      'utf8',
    );

    for (const [name, content] of [
      ['bin/lib/autostart.js', autostartModule],
      ['install-service.sh', installScript],
      ['AirBridge.app/Contents/MacOS/AirBridge', appLauncher],
    ]) {
      assert.equal(
        content.includes('/tmp/airbridge.log'),
        false,
        `${name} must not log to /tmp/airbridge.log`,
      );
    }

    assert.equal(
      autostartModule.includes("'Library', 'Logs', 'AirBridge'"),
      true,
      'bin/lib/autostart.js must use Library/Logs/AirBridge',
    );
    assert.equal(
      autostartModule.includes('mode: 0o700') &&
        autostartModule.includes('chmod(target.logDir, 0o700)'),
      true,
      'bin/lib/autostart.js must enforce 0o700 on log dir',
    );

    assert.match(
      installScript,
      /bin\/airbridge\.js"?\s+service\s+install/,
      'install-service.sh must delegate service installation to bin/airbridge.js service install',
    );

    assert.equal(
      appLauncher.includes('$HOME/Library/Logs/AirBridge'),
      true,
      'AirBridge.app/Contents/MacOS/AirBridge must use $HOME/Library/Logs/AirBridge',
    );
    assert.equal(
      appLauncher.includes('chmod 700'),
      true,
      'AirBridge.app/Contents/MacOS/AirBridge must enforce chmod 700 on log dir',
    );
  });
});
