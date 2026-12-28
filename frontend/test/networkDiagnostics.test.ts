import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildDiagnosticReport,
  buildFallbackFirewallCommands,
  buildProbeLogEntries,
  createInitialProbes,
  formatDiagnosticLogs,
  runNetworkDiagnostics,
  sanitizeDiagnosticText,
  type DiagnosticProbeResult,
  type ServerDiagnosticsPayload,
} from '../src/utils/networkDiagnostics.ts';

describe('buildFallbackFirewallCommands', () => {
  it('includes UDP 5353 mDNS rules for macOS, Windows, and Linux (HTTP only)', () => {
    const cmds = buildFallbackFirewallCommands(5050, null);

    // macOS: UDP 5353 verification
    assert.ok(
      cmds.macos.some(
        (entry) =>
          entry.label.includes('5353') && entry.command.includes('lsof -nP -iUDP:5353')
      ),
      'macOS fallback commands must include UDP 5353 mDNS verification'
    );

    // Windows: inbound UDP 5353 allow rule
    assert.ok(
      cmds.windows.some(
        (entry) =>
          entry.label.includes('5353') &&
          entry.command.includes('-Protocol UDP') &&
          entry.command.includes('-LocalPort 5353') &&
          entry.command.includes('-Action Allow')
      ),
      'Windows fallback commands must include inbound UDP 5353 allow rule'
    );

    // Linux: UFW and firewalld 5353/udp rules
    const ufw = cmds.linux.find((entry) => entry.command.includes('ufw'));
    const firewalld = cmds.linux.find((entry) => entry.command.includes('firewall-cmd'));
    assert.ok(ufw, 'Linux fallback commands must include UFW rule');
    assert.ok(firewalld, 'Linux fallback commands must include firewalld rule');
    assert.ok(ufw.command.includes('5050/tcp'));
    assert.ok(ufw.command.includes('5353/udp'));
    assert.ok(firewalld.command.includes('--add-port=5050/tcp'));
    assert.ok(firewalld.command.includes('--add-port=5353/udp'));
  });

  it('includes HTTP, HTTPS, and UDP 5353 rules when HTTPS port is configured', () => {
    const cmds = buildFallbackFirewallCommands(5050, 5443);

    assert.ok(cmds.macos.some((entry) => entry.command.includes('5050,5443')));
    assert.ok(cmds.macos.some((entry) => entry.command.includes('iUDP:5353')));

    assert.ok(cmds.windows.some((entry) => entry.command.includes('-LocalPort 5050')));
    assert.ok(cmds.windows.some((entry) => entry.command.includes('-LocalPort 5443')));
    assert.ok(cmds.windows.some((entry) => entry.command.includes('-Protocol UDP -LocalPort 5353')));

    const ufw = cmds.linux.find((entry) => entry.command.includes('ufw'));
    const firewalld = cmds.linux.find((entry) => entry.command.includes('firewall-cmd'));
    assert.ok(ufw?.command.includes('5050/tcp'));
    assert.ok(ufw?.command.includes('5443/tcp'));
    assert.ok(ufw?.command.includes('5353/udp'));
    assert.ok(firewalld?.command.includes('--add-port=5050/tcp'));
    assert.ok(firewalld?.command.includes('--add-port=5443/tcp'));
    assert.ok(firewalld?.command.includes('--add-port=5353/udp'));
  });
});

describe('buildDiagnosticReport & sanitization', () => {
  const sampleProbes: DiagnosticProbeResult[] = [
    {
      id: 'browser',
      label: 'Browser Network',
      status: 'pass',
      summary: 'Browser is online',
      detail: 'Local network adapter active',
    },
    {
      id: 'http_info',
      label: 'HTTP Server (/api/info)',
      status: 'pass',
      summary: 'Host reachable (21ms)',
      detail: '192.168.1.25:5050',
      latencyMs: 21,
    },
    {
      id: 'host_diagnostics',
      label: 'Host Diagnostics (/api/diagnostics)',
      status: 'warn',
      summary: 'Room PIN required for host diagnostics',
      detail: 'HTTP 401',
      latencyMs: 14,
    },
    {
      id: 'websocket',
      label: 'WebSocket Handshake',
      status: 'fail',
      summary: 'WebSocket handshake failed',
      detail: 'ws://192.168.1.25:5050/ws?id=dev_1&pin=4821&hostToken=host_secret_abc123',
      latencyMs: 32,
      hint: 'Check firewall or Room PIN.',
    },
  ];

  it('redacts PINs, session tokens, host tokens, Bearer tokens, and explicit runtime secrets', () => {
    const raw =
      'GET /ws?pin=4821&hostToken=host_secret_abc123&sessionToken=sess_xyz987&deviceToken=dev_tok_555\n' +
      'x-airbridge-host-token: super_secret_host_val\n' +
      'Authorization: Bearer jwt_secret_token_999\n' +
      'Raw leaked value: my_runtime_secret_42';

    const sanitized = sanitizeDiagnosticText(raw, ['my_runtime_secret_42', '4821']);
    assert.ok(!sanitized.includes('4821'));
    assert.ok(!sanitized.includes('host_secret_abc123'));
    assert.ok(!sanitized.includes('sess_xyz987'));
    assert.ok(!sanitized.includes('dev_tok_555'));
    assert.ok(!sanitized.includes('super_secret_host_val'));
    assert.ok(!sanitized.includes('jwt_secret_token_999'));
    assert.ok(!sanitized.includes('my_runtime_secret_42'));
    assert.ok(sanitized.includes('[REDACTED]'));
  });

  it('builds a sanitized offline report when serverDiagnostics is null (e.g. 401/403 or unreachable)', () => {
    const report = buildDiagnosticReport({
      generatedAt: Date.UTC(2026, 3, 1, 12, 0, 0),
      isConnected: false,
      connectionState: 'reconnecting',
      lastCloseEvent: {
        code: 1006,
        reason: 'Rejected token=sess_leak_12345 pin=4821',
        timestamp: Date.UTC(2026, 3, 1, 11, 59, 55),
      },
      isHost: false,
      httpPort: 5050,
      httpsPort: null,
      probes: sampleProbes,
      serverDiagnostics: null,
      selectedOs: 'linux',
      secretsToRedact: ['4821', 'host_secret_abc123', 'sess_leak_12345'],
    });

    assert.ok(report.includes('AirBridge Diagnostic Report'));
    assert.ok(report.includes('State: reconnecting'));
    assert.ok(report.includes('Last Close Event: code 1006'));
    assert.ok(report.includes('Ports: HTTP 5050'));
    assert.ok(report.includes('Host Diagnostics: unavailable'));
    assert.ok(report.includes('[Firewall Commands (linux)]'));
    assert.ok(report.includes('5353/udp'));
    assert.ok(report.includes('[Recent Logs]'));

    // Ensure no secrets leaked into probes, close reason, or logs
    assert.ok(!report.includes('4821'));
    assert.ok(!report.includes('host_secret_abc123'));
    assert.ok(!report.includes('sess_leak_12345'));
  });

  it('includes server diagnostics, interfaces, and formatted logs when host diagnostics succeed', () => {
    const serverDiag: ServerDiagnosticsPayload = {
      ok: true,
      timestamp: Date.UTC(2026, 3, 1, 12, 0, 0),
      hostname: 'studio-mac',
      platform: 'darwin',
      os: 'macOS 24.1',
      isHost: true,
      ports: { http: 5050, https: 5443 },
      primaryIp: '192.168.1.25',
      interfaces: [
        {
          interface: 'en0',
          address: '192.168.1.25',
          isWifi: true,
          isEthernet: false,
          isHotspot: false,
          isVirtual: false,
          isVpn: false,
          isPrimary: true,
        },
      ],
      websocket: { activeClients: 2, uniqueDevices: 2, maxClients: 50 },
      officeSecurity: { enabled: true, requireApproval: true },
      roomSettings: { maxParticipants: 10 },
      firewall: {
        hostOs: 'macos',
        commands: buildFallbackFirewallCommands(5050, 5443),
      },
    };

    const probeLogs = buildProbeLogEntries(sampleProbes, Date.UTC(2026, 3, 1, 12, 0, 0), [
      '4821',
      'host_secret_abc123',
    ]);
    const formattedLogs = formatDiagnosticLogs(probeLogs, ['4821', 'host_secret_abc123']);
    assert.ok(formattedLogs.includes('Browser Network'));
    assert.ok(!formattedLogs.includes('host_secret_abc123'));

    const report = buildDiagnosticReport({
      generatedAt: Date.UTC(2026, 3, 1, 12, 0, 0),
      isConnected: true,
      connectionState: 'connected',
      lastCloseEvent: null,
      isHost: true,
      probes: sampleProbes,
      serverDiagnostics: serverDiag,
      logs: probeLogs,
      secretsToRedact: ['4821', 'host_secret_abc123'],
    });

    assert.ok(report.includes('Role: host'));
    assert.ok(report.includes('Ports: HTTP 5050, HTTPS 5443'));
    assert.ok(report.includes('WebSocket Clients: 2/50 (2 unique devices)'));
    assert.ok(report.includes('Office Security: enabled (approval required)'));
    assert.ok(report.includes('- en0: 192.168.1.25 [primary, wifi]'));
    assert.ok(report.includes('lsof -nP -iUDP:5353'));
    assert.ok(!report.includes('4821'));
    assert.ok(!report.includes('host_secret_abc123'));
  });

  it('reports explicit server_stopped (4006) and restarting (4005) diagnostics states', async () => {
    const controller = new AbortController();
    const stoppedRun = await runNetworkDiagnostics({
      isConnected: false,
      connectionState: 'server_stopped',
      lastCloseEvent: { code: 4006, reason: 'Server stopping', timestamp: Date.now() },
      signal: controller.signal,
      isBrowserOnline: () => true,
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
      resolveUrl: (p) => `http://127.0.0.1:5050${p}`,
      getHeaders: () => ({}),
    });

    const stoppedWsProbe = stoppedRun.probes.find((p) => p.id === 'websocket');
    assert.ok(stoppedWsProbe);
    assert.equal(stoppedWsProbe.status, 'fail');
    assert.match(stoppedWsProbe.summary, /4006/);

    const stoppedHttpProbe = stoppedRun.probes.find((p) => p.id === 'http_info');
    assert.ok(stoppedHttpProbe);
    assert.match(stoppedHttpProbe.summary, /4006/);
    assert.doesNotMatch(stoppedHttpProbe.hint ?? '', /Wi-Fi|firewall/i);

    const stoppedDiagProbe = stoppedRun.probes.find((p) => p.id === 'host_diagnostics');
    assert.ok(stoppedDiagProbe);
    assert.equal(stoppedDiagProbe.hint, undefined);

    const restartingRun = await runNetworkDiagnostics({
      isConnected: false,
      connectionState: 'restarting',
      lastCloseEvent: { code: 4005, reason: 'Server restarting', timestamp: Date.now() },
      signal: controller.signal,
      isBrowserOnline: () => true,
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
      resolveUrl: (p) => `http://127.0.0.1:5050${p}`,
      getHeaders: () => ({}),
    });

    const restartingWsProbe = restartingRun.probes.find((p) => p.id === 'websocket');
    assert.ok(restartingWsProbe);
    assert.equal(restartingWsProbe.status, 'warn');
    assert.match(restartingWsProbe.summary, /4005/);
  });

  it('includes hostClipboard status and hint in buildDiagnosticReport when provided', () => {
    const report = buildDiagnosticReport({
      isConnected: true,
      connectionState: 'connected',
      lastCloseEvent: null,
      probes: createInitialProbes(),
      serverDiagnostics: {
        ok: true,
        timestamp: Date.now(),
        hostname: 'linux-box',
        platform: 'linux',
        os: 'Linux 6.8',
        isHost: true,
        ports: { http: 5050, https: null },
        primaryIp: '192.168.1.20',
        interfaces: [],
        websocket: { activeClients: 1, uniqueDevices: 1, maxClients: 100 },
        officeSecurity: { enabled: false, requireApproval: false },
        roomSettings: { maxParticipants: 0 },
        firewall: { hostOs: 'linux', commands: { macos: [], windows: [], linux: [] } },
        hostClipboard: {
          platform: 'linux',
          displayServer: 'x11',
          status: 'partial',
          canRead: true,
          canWrite: true,
          canReadImage: false,
          canWriteImage: false,
          canWatch: false,
          readTool: 'xsel',
          writeTool: 'xsel',
          hint: 'xsel only supports text clipboard sync. Install xclip to enable image clipboard sync (e.g. sudo apt install xclip).',
        },
      },
    });
    assert.match(report, /Host Clipboard: partial \(displayServer=x11, text=yes, images=no, tools=xsel\)/);
    assert.match(report, /Host Clipboard Hint: .*xclip/);
  });
});
