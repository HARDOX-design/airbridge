import {Pair,pack,unpack} from './src/pairing';
import {Session} from './src/session';
import {prepare} from './src/files';

const output = document.querySelector('#results');
const log = message => {output.textContent += message + '\n';};
const check = (condition,note) => {if(!condition) throw Error(note)};
const timeout = (ms=8000) => new Promise((_,reject)=>setTimeout(()=>reject(Error('Timed out waiting for a peer')),ms));
async function waitFor(predicate) {
  const until = Date.now()+10000;
  while (!predicate()) {
    if(Date.now()>until) throw Error('Timeout ' + predicate);
    await new Promise(r=>setTimeout(r,10));
  }
}
function observe(dc) {
  const peer = {notes:[],records:[],errors:[]};
  peer.session = new Session(dc,{
    accepted:name=>peer.name=name,
    note:note=>peer.notes.push(note),
    update:item=>{peer.item=item;peer.records.push(item)},
    disconnect:()=>peer.errors.push('Disconnected unexpectedly'),
    problem:e=>peer.errors.push(e),
  });
  return peer;
}
function portChannel(port) {
  port.send=data=>port.postMessage(data);
  port.readyState='open';
  port.bufferedAmount=0;
  return port;
}
const peers = [];
async function pair() {
  if (location.hash === '#transport') {
    log('Transport test using MessageChannel. Wi-Fi and WebRTC are excluded.');
    const {port1,port2} = new MessageChannel();
    const a = portChannel(port1), b = portChannel(port2);
    peers.push(a,b);
    return [observe(a),observe(b)];
  }
  log('Using two WebRTC peers on this device with no STUN or TURN.');
  function create() {
    const p = Promise.withResolvers();
    const instance = new Pair({ready:(channel,code)=>p.resolve({channel,code}),problem:p.reject});
    peers.push(instance);
    return [instance,p.promise];
  }
  const [a,left] = create(),[b,right] = create();
  const offer = await a.invite();
  const reply = await b.reply(await unpack(offer,'offer'));
  await a.connect(await unpack(reply,'answer'));
  const [l,r] = await Promise.race([Promise.all([left,right]),timeout(18000)]);
  check(l.code===r.code && l.code.length===6,'Verification mismatch');
  log('PASS  Invite, reply, encrypted channel and matching verification codes');
  return [observe(l.channel),observe(r.channel)];
}
async function main() {
  const fake = {id:'a'.repeat(32),type:'offer',sdp:[
    'v=0','m=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'a=fingerprint:sha-256 ' + '55:'.repeat(31)+'55',
    'a=candidate:12 1 udp 100 device.local 55555 typ host',
    'a=candidate:13 1 udp 10 203.0.113.1 55555 typ relay',
  ].join('\r\n')};
  const code=await pack(fake);
  const offer=await unpack(code,'offer');
  check(!offer.sdp.includes('relay') && offer.sdp.includes('device.local'),'Nonlocal candidates');
  await unpack(code,'answer').then(()=>{throw Error('An invite was accepted as a reply')},()=>{});
  log('PASS  Reject wrong code type and filter relay candidates');
  const [a,b]=await pair();
  const bytes=new Uint8Array(5*1024*1024+101);
  for(let i=0;i<bytes.length;i++) bytes[i]=(i*71+5)%251;
  const file=new File([bytes],'photo.raw');
  const payload=prepare([{file,relativePath:file.name}]);
  let blocked=false;
  try{a.session.offer(payload)}catch{blocked=true}
  check(blocked,'Sent data before verification');
  a.session.verify('Left');b.session.verify('Right');
  await waitFor(()=>a.name==='Right' && b.name==='Left');
  a.session.text('chat','Message one');
  b.session.text('clip','• परीक्षण •');
  await waitFor(()=>a.notes.some(n=>n.incoming&&n.text==='• परीक्षण •')&&b.notes.some(n=>n.incoming&&n.text==='Message one'));
  log('PASS  Verification gate, chat and Unicode clipboard text');
  a.session.offer(payload);
  await waitFor(()=>b.item?.state==='offered');
  check(!b.item.done,'Received before approval');
  b.session.cancel(b.item);
  await waitFor(()=>a.item?.state==='declined');
  log('PASS  Decline before transfer');
  a.session.offer(payload);
  await waitFor(()=>b.item?.state==='offered');
  await b.session.accept(b.item.id,false);
  await waitFor(()=>b.item.state==='complete'&&a.item.state==='complete');
  const received=new Uint8Array(await (await fetch(b.item.url)).arrayBuffer());
  check(received.length===bytes.length&&received.every((x,i)=>x===bytes[i]),'Byte mismatch');
  log('PASS  5 MiB + 101 bytes match after multiple flow-control windows');
  const retained=b.item.url;
  b.session.offer(prepare([{file:new File([],'zero.txt'),relativePath:'zero.txt'}]));
  await waitFor(()=>a.item.state==='offered');
  await a.session.accept(a.item.id,false);
  await waitFor(()=>a.item.state==='complete'&&b.item.state==='complete');
  check((await (await fetch(a.item.url)).blob()).size===0,'Empty file mismatch');
  log('PASS  Empty file in the reverse direction');
  const folder=prepare([{file:new File(['sample'],'a.txt'),relativePath:'Folder/nested/a.txt'},
    {file:new File(['other'],'b.txt'),relativePath:'Folder/b.txt'}]);
  a.session.offer(folder);
  await waitFor(()=>b.item.state==='offered');
  await b.session.accept(b.item.id,false);
  await waitFor(()=>b.item.state==='complete'&&a.item.state==='complete');
  const zip=new Uint8Array(await(await fetch(b.item.url)).arrayBuffer());
  check(folder.size===zip.length && zip[0]===80 && zip[1]===75,'ZIP size mismatch');
  const download=document.createElement('a');
  download.href=b.item.url;download.download='folder.zip';download.textContent='Check folder archive';
  document.body.append(download);
  log('PASS  Nested folder ZIP delivered with the advertised byte count');
  check(!a.errors.length&&!b.errors.length,'Unexpected failure');
  const kept=b.session.takeDownloads();
  a.session.close();b.session.close();
  check(kept.some(f=>f.url===retained) && (await(await fetch(retained)).blob()).size===bytes.length,'Download lost');
  log('PASS  Received content remains accessible after ending the session');
  log('ALL PASSED');
}
main().catch(e=>log('FAILED  '+e.message)).finally(()=>peers.forEach(p=>p.close()));
