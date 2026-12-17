export type Signal = { id: string; type: 'offer' | 'answer'; sdp: string };
export const INVITE_MS = 5 * 60_000;
const networkHelp = 'No direct route. Use the same Wi-Fi, allow local network access and try a new invite.';
const maxSize = 24576;

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
}

async function bounded(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const bytes = new Uint8Array(maxSize);
  let pos = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) return bytes.slice(0, pos);
      if (item.value.byteLength > maxSize - pos) throw Error('Code is too large.');
      bytes.set(item.value, pos);
      pos += item.value.byteLength;
    }
  } finally { await reader.cancel(); }
}

// Send only host candidates. No STUN, TURN, signaling endpoint or trickle-ICE dependency.
function localCandidate(line: string) {
  const fields = line.split(/\s+/);
  if (!/^a=candidate:[A-Za-z0-9+/]+$/.test(fields[0]) ||
      fields[1] !== '1' || fields[2]?.toLowerCase() !== 'udp' ||
      !/^\d+$/.test(fields[5]) || +fields[5] < 1 || +fields[5] > 65535 ||
      fields[6] !== 'typ' || fields[7] !== 'host') return false;
  const address = fields[4].toLowerCase();
  if (/^[a-z0-9-]{1,63}\.local\.?$/.test(address)) return true;
  if (address.includes(':')) return /^(?:f[cd][a-f0-9]{2}:|fe[89ab][a-f0-9]:|::1$)[a-f0-9:]*$/.test(address);
  const ip = address.split('.').map(Number);
  return ip.length === 4 && /^\d{1,3}(\.\d{1,3}){3}$/.test(address) && ip.every(n => n <= 255) &&
    (ip[0] === 10 || ip[0] === 127 || (ip[0] === 192 && ip[1] === 168) ||
     (ip[0] === 172 && ip[1] >= 16 && ip[1] < 32) || (ip[0] === 169 && ip[1] === 254));
}

function localSDP(sdp: string) {
  const lines = sdp.trim().split(/\r?\n/);
  if (lines.some(s => /[\x00-\x09\x0b-\x1f]/.test(s)) ||
      lines.filter(s => s.startsWith('m=')).length !== 1 ||
      !lines.some(s => /^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel$/.test(s)) ||
      !lines.some(s => /^a=fingerprint:sha-256 ([0-9A-F]{2}:){31}[0-9A-F]{2}$/i.test(s)))
    throw Error('Unsupported pairing code.');
  const filtered = lines.filter(s => !/^a=candidate:/i.test(s) || localCandidate(s));
  if (!filtered.some(s => s.startsWith('a=candidate:'))) throw Error(networkHelp);
  // Replace the default address as well. Only explicit, local ICE candidates should be used.
  return filtered.map(s => s.startsWith('c=') ? 'c=IN IP4 0.0.0.0' : s).join('\r\n') + '\r\n';
}

export async function pack(signal: Signal) {
  const value = JSON.stringify({...signal, sdp:localSDP(signal.sdp)});
  const stream = new Blob([value]).stream().pipeThrough(new CompressionStream('deflate'));
  return 'AB2.' + base64url(await bounded(stream));
}

export async function unpack(text: string, expected: Signal['type']): Promise<Signal> {
  const code = text.replace(/\s+/g,'');
  if (code.length > 8192 || !/^AB2\.[A-Za-z0-9_-]+$/.test(code))
    throw Error('Paste the complete AirBridge ' + (expected === 'offer' ? 'invite' : 'reply') + ' code, starting with AB2.');
  let value: Signal;
  try {
    const raw = atob(code.slice(4).replaceAll('-','+').replaceAll('_','/'));
    const data = Uint8Array.from(raw, c => c.charCodeAt(0));
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate'));
    value = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(await bounded(stream)));
    if (!value || typeof value.id !== 'string' || !/^[a-f0-9]{32}$/.test(value.id) ||
        typeof value.sdp !== 'string') throw Error();
    value.sdp = localSDP(value.sdp);
  } catch { throw Error('This code is incomplete or invalid. Copy it again from AirBridge.'); }
  if (value.type !== expected) throw Error(expected === 'offer' ?
    'Use the invite code from the device that started pairing.' :
    'Use the reply code shown on the joining device.');
  return {type:expected, id:value.id, sdp:value.sdp};
}

async function gather(pc: RTCPeerConnection) {
  await pc.setLocalDescription();
  if (pc.iceGatheringState === 'complete') return;
  await new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timeout);
      pc.removeEventListener('icegatheringstatechange', ready);
      resolve();
    };
    const ready = () => { if (pc.iceGatheringState === 'complete') done(); };
    const timeout = setTimeout(done, 6500);
    pc.addEventListener('icegatheringstatechange', ready);
    ready();
  });
}

async function verificationCode(pc: RTCPeerConnection) {
  const prints = [pc.localDescription, pc.remoteDescription].map(d =>
    d?.sdp.match(/^a=fingerprint:sha-256 ([A-F0-9:]+)/im)?.[1]?.toLowerCase());
  if (!prints[0] || !prints[1] || prints[0] === prints[1]) throw Error('Could not verify this connection.');
  const data = new TextEncoder().encode(prints.sort().join('|'));
  const hash = new DataView(await crypto.subtle.digest('SHA-256', data));
  return String(hash.getUint32(0) % 1_000_000).padStart(6, '0');
}

type Events = {
  ready: (channel: RTCDataChannel, digits: string) => void;
  problem: (message: string) => void;
};

export class Pair {
  private pc = new RTCPeerConnection({iceServers: []});
  private id = crypto.randomUUID().replaceAll('-', '');
  private channel?: RTCDataChannel;
  private closed = false;
  private expiry: ReturnType<typeof setTimeout>;
  private lost?: ReturnType<typeof setTimeout>;
  private events: Events;

  constructor(events: Events) {
    this.events = events;
    this.expiry = setTimeout(() => this.fail('Invite expired. Start a new connection.'), INVITE_MS);
    this.pc.onconnectionstatechange = () => {
      clearTimeout(this.lost);
      if (this.pc.connectionState === 'failed') this.fail(networkHelp);
      if (this.pc.connectionState === 'disconnected') {
        this.lost = setTimeout(() => this.fail('Connection lost. Pair again to resume sharing.'), 12000);
      }
    };
  }

  private fail(message: string) {
    if (this.closed) return;
    this.close();
    this.events.problem(message);
  }

  private attach(channel: RTCDataChannel) {
    if (this.closed || this.channel || channel.label !== 'airbridge-v2' || !channel.ordered) {
      channel.close();
      return;
    }
    this.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.onclose = () => this.fail('The other device disconnected.');
    channel.onerror = () => this.fail('Connection interrupted. Pair again to retry.');
    const opened = async () => {
      clearTimeout(this.expiry);
      try {
        const digits = await verificationCode(this.pc);
        if (!this.closed) this.events.ready(channel, digits);
      } catch { this.fail('Unable to verify the pair. Create a fresh invite.'); }
    };
    if (channel.readyState === 'open') void opened();
    else channel.onopen = opened;
  }

  async invite() {
    this.attach(this.pc.createDataChannel('airbridge-v2', {ordered:true}));
    await gather(this.pc);
    return pack({id:this.id, type:'offer', sdp:this.pc.localDescription!.sdp});
  }

  async reply(offer: Signal) {
    this.id = offer.id;
    this.pc.ondatachannel = event => this.attach(event.channel);
    await this.pc.setRemoteDescription({type:'offer', sdp:offer.sdp});
    await gather(this.pc);
    return pack({id:this.id, type:'answer', sdp:this.pc.localDescription!.sdp});
  }

  async connect(reply: Signal) {
    if (reply.id !== this.id) throw Error('This reply belongs to another invite. Use the latest reply.');
    await this.pc.setRemoteDescription({type:'answer', sdp:reply.sdp});
    if (!this.closed && this.channel?.readyState !== 'open') {
      clearTimeout(this.expiry);
      this.expiry = setTimeout(() => this.fail(networkHelp), 30000);
    }
  }

  close() {
    this.closed = true;
    clearTimeout(this.expiry);
    clearTimeout(this.lost);
    this.channel?.close();
    this.pc.close();
  }
}
