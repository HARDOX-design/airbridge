// The packaged dashboard connects to the AirBridge service on this computer.
export function serverOrigin(): string {
  return window.location.protocol === 'chrome-extension:'
    ? 'http://localhost:5050'
    : window.location.origin;
}

export function serverUrl(path: string): string {
  const origin = serverOrigin();
  const url = new URL(path, origin);
  if (url.origin !== origin) throw new Error('Invalid AirBridge server URL');
  return url.href;
}

export function isLoopbackServer(): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(serverOrigin()).hostname);
}
