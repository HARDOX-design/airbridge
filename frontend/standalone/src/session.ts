import { safeName, type Payload } from './files';

export type Item = { id:string; name:string; count:number; size:number; done:number;
  state:'offered'|'moving'|'complete'|'declined'|'cancelled'|'failed'; incoming:boolean; url?:string };
export type Note = { kind:'clip'|'chat'; text:string; incoming:boolean; time:number };
type Events = {
  accepted:(peer:string) => void;
  update:(item:Item) => void;
  note:(note:Note) => void;
  problem:(msg:string) => void;
  disconnect:() => void;
};
type Incoming = {item:Item; writer?:FileSystemWritableFileStream; parts:ArrayBuffer[]; ack:number};
type Outgoing = {item:Item; source:Payload; ack:number; resume?:()=>void};
export const MAX_BLOB = 256 * 1024 * 1024;
const chunkSize = 16 * 1024;
const windowSize = 2 * 1024 * 1024;
const invalid = 'Unexpected transfer data. Pair again with a trusted device.';

export const picker = (window as Window & {
  showSaveFilePicker?:(options:{suggestedName:string}) => Promise<FileSystemFileHandle>
}).showSaveFilePicker?.bind(window);

export class Session {
  private dc: RTCDataChannel;
  private events: Events;
  private sent?: Outgoing;
  private receiving?: Incoming;
  private local = false;
  private remote = false;
  private closed = false;
  private buffered = new Map<string,Item & {url:string}>();
  private queue = Promise.resolve();
  private pending = 0;

  constructor(channel:RTCDataChannel, events: Events) {
    this.dc = channel;
    this.events = events;
    channel.bufferedAmountLowThreshold = windowSize/2;
    channel.onbufferedamountlow = () => this.sent?.resume?.();
    channel.onmessage = event => {
      const value = event.data;
      const size = typeof value === 'string' ? value.length : value?.byteLength;
      if (!(size >= 0 && size <= 64 * 1024) || (this.pending += size + 32) > 8 * 1024 * 1024) {
        this.disconnect();
        return;
      }
      // Write in order even when the destination is a slow filesystem.
      this.queue = this.queue.then(async () => {
        this.pending -= size + 32;
        if (!this.closed) await this.receive(value);
      }).catch(() => this.disconnect());
    };
  }

  private disconnect() {
    if (!this.closed) {
      this.events.disconnect();
      this.close();
    }
  }

  private send(value:object) {
    if (this.closed || this.dc.readyState !== 'open') throw Error('Connection closed.');
    this.dc.send(JSON.stringify(value));
  }

  verify(name:string) {
    if (this.local) return;
    this.send({type:'verify', name:name.slice(0,40)});
    this.local = true;
  }

  text(kind:Note['kind'], text:string) {
    if (!this.local || !this.remote || !text.trim() || text.length > 8000) throw Error('Enter up to 8,000 characters.');
    this.send({type:kind,text});
    this.events.note({kind,text,incoming:false,time:Date.now()});
  }

  offer(source:Payload) {
    if (!this.local || !this.remote || this.sent) throw Error('Finish the current transfer first.');
    const id = crypto.randomUUID();
    const {name,size,count} = source;
    this.send({type:'file',id,name,size,count});
    const item:Item = {id,name,size,count,done:0,state:'offered',incoming:false};
    this.sent = {item,source,ack:0};
    this.events.update({...item});
  }

  private memoryLeft() {
    let left = MAX_BLOB;
    for (const f of this.buffered.values()) left -= f.size;
    return left;
  }

  async accept(id:string, saveAs:boolean) {
    const r = this.receiving;
    if (!r || r.item.id !== id || r.item.state !== 'offered') return;
    if (saveAs && picker) {
      const handle = await picker({suggestedName:r.item.name});
      if (r !== this.receiving || r.item.state !== 'offered') return;
      const writer = await handle.createWritable();
      if (r !== this.receiving || r.item.state !== 'offered') { await writer.abort(); return; }
      r.writer = writer;
    } else if (r.item.size > this.memoryLeft()) {
      throw Error(picker ? 'Choose Save as to stream this file to disk.' :
        'The in-tab limit is 256 MB. Clear received files or use desktop Chrome to save directly.');
    }
    r.item.state = 'moving';
    this.events.update({...r.item});
    this.send({type:'start',id});
  }

  private stop(transfer:Incoming|Outgoing, state:Item['state']) {
    if ('source' in transfer) {
      this.sent = undefined;
      transfer.resume?.();
    } else {
      this.receiving = undefined;
      transfer.parts = [];
      void transfer.writer?.abort().catch(() => {});
    }
    transfer.item.state = state;
    this.events.update({...transfer.item});
  }

  cancel(item:Item) {
    const flow = item.incoming ? this.receiving : this.sent;
    if (flow?.item.id !== item.id) return;
    const declined = item.incoming && item.state === 'offered';
    this.stop(flow,declined ? 'declined':'cancelled');
    this.send({type:declined?'decline':'cancel',id:item.id});
  }

  private waitForSpace(flow:Outgoing) {
    return new Promise<void>((resolve,reject) => {
      const expiry = setTimeout(() => reject(Error('The other device stopped responding.')),60000);
      flow.resume = () => {
        clearTimeout(expiry);
        flow.resume = undefined;
        resolve();
      };
    });
  }

  private async transmit(flow:Outgoing) {
    const item = flow.item;
    item.state = 'moving';
    this.events.update({...item});
    try {
      for await (const data of flow.source.chunks()) {
        for (let i = 0; i < data.byteLength; i += chunkSize) {
          while (flow === this.sent && (this.dc.bufferedAmount >= windowSize || item.done - flow.ack >= windowSize)) {
            await this.waitForSpace(flow);
          }
          if (flow !== this.sent) return;
          const bytes = data.slice(i, i + chunkSize);
          this.dc.send(bytes.buffer);
          item.done += bytes.byteLength;
        }
      }
      if (flow !== this.sent) return;
      if (item.done !== item.size) throw Error('The selected file changed. Choose it again.');
      this.send({type:'end',id:item.id});
    } catch (error) {
      if (flow !== this.sent) return;
      this.stop(flow,'failed');
      this.events.problem(error instanceof Error ? error.message : 'Transfer failed.');
      if (this.dc.readyState === 'open') this.send({type:'cancel',id:item.id});
    }
  }

  private async write(bytes:ArrayBuffer) {
    const r = this.receiving;
    if (!r) return; // Previously queued chunks can arrive after a local cancellation.
    if (r.item.state !== 'moving' || !bytes.byteLength || bytes.byteLength > chunkSize ||
        r.item.done + bytes.byteLength > r.item.size) throw Error(invalid);
    try {
      if (r.writer) await r.writer.write(bytes);
      else if (r.parts.length < 32768) r.parts.push(bytes);
      else throw Error('Too many fragments.');
      if (r !== this.receiving) return;
      r.item.done += bytes.byteLength;
      if (r.item.done - r.ack >= windowSize/4 || r.item.done === r.item.size) {
        r.ack = r.item.done;
        this.send({type:'ack',id:r.item.id,done:r.ack});
        this.events.update({...r.item});
      }
    } catch {
      if (r === this.receiving) this.saveFailed(r);
    }
  }

  private saveFailed(r:Incoming) {
    this.stop(r,'failed');
    this.send({type:'cancel',id:r.item.id});
    this.events.problem('Could not write the file. Check available storage and try again.');
  }

  private async complete(r:Incoming) {
    const item = r.item;
    if (item.state !== 'moving' || item.done !== item.size) throw Error(invalid);
    try {
      if (r.writer) await r.writer.close();
      else {
        const url = URL.createObjectURL(new Blob(r.parts,{type:'application/octet-stream'}));
        this.buffered.set(item.id,{...item,state:'complete',url});
        item.url = url;
      }
    } catch {
      if (r === this.receiving) this.saveFailed(r);
      return;
    }
    if (r !== this.receiving) return;
    this.receiving = undefined;
    item.state = 'complete';
    this.events.update({...item});
    this.send({type:'received', id:item.id});
  }

  private async receive(data:unknown) {
    if (data instanceof ArrayBuffer) return this.write(data);
    if (typeof data !== 'string') throw Error(invalid);
    const msg = JSON.parse(data);
    if (msg.type === 'verify' && !this.remote && typeof msg.name === 'string') {
      this.remote = true;
      this.events.accepted(msg.name.trim().slice(0,40) || 'Nearby device');
      return;
    }
    if (!this.local || !this.remote) throw Error(invalid);
    const {type,id} = msg;
    if (type === 'chat' || type === 'clip') {
      if (typeof msg.text !== 'string' || !msg.text.trim() || msg.text.length > 8000) throw Error(invalid);
      this.events.note({kind:type,text:msg.text,incoming:true,time:Date.now()});
      return;
    }
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw Error(invalid);
    const out = this.sent, incoming = this.receiving;
    if (type === 'file') {
      const {name,size,count} = msg;
      if (incoming || this.buffered.has(id) || id === out?.item.id ||
          typeof name !== 'string' || !name || name.length > 1024 ||
          !Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(count) || count <= 0)
        throw Error(invalid);
      const item:Item = {id,size,count,name:safeName(name),incoming:true,state:'offered',done:0};
      this.receiving = {item,parts:[],ack:0};
      this.events.update({...item});
    } else if (type === 'end' && incoming?.item.id === id) {
      await this.complete(incoming);
    } else if (type === 'cancel' && incoming?.item.id === id) {
      this.stop(incoming,'cancelled');
    } else if (out && out.item.id === id) {
      if (type === 'start' && out.item.state === 'offered') void this.transmit(out);
      else if (type === 'decline' || type === 'cancel') this.stop(out,type === 'decline'?'declined':'cancelled');
      else if (type === 'ack' && Number.isSafeInteger(msg.done) && msg.done > out.ack && msg.done <= out.item.done) {
        out.ack = msg.done;
        out.resume?.();
        this.events.update({...out.item,done:out.ack});
      } else if (type === 'received' && out.item.state === 'moving' && out.item.done === out.item.size) {
        this.sent = undefined;
        out.item.state = 'complete';
        this.events.update({...out.item});
      }
    }
  }

  // Leaving the session must not destroy accepted, unsaved downloads.
  takeDownloads() {
    const downloads = Array.from(this.buffered.values());
    this.buffered.clear();
    return downloads;
  }

  release(id:string) {
    const download = this.buffered.get(id);
    if (download) URL.revokeObjectURL(download.url);
    this.buffered.delete(id);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.dc.onmessage = this.dc.onbufferedamountlow = null;
    if (this.sent) this.stop(this.sent,'cancelled');
    if (this.receiving) this.stop(this.receiving,'cancelled');
    for (const id of this.buffered.keys()) this.release(id);
  }
}
