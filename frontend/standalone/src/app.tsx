import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowLeft, ArrowRight, ArrowRightLeft, Check, CircleHelp, CircleAlert, Clock3, Laptop, Link2,
  LoaderCircle, LockKeyhole, Moon, Pencil, QrCode, ShieldCheck, Smartphone, Sun, Unplug, X
} from 'lucide-react';
import { AirBridgeEmblem } from '../../src/components/AirBridgeLogo';
import { Pair, unpack, INVITE_MS } from './pairing';
import { Session, type Item, type Note } from './session';
import { CodeEntry, errorText, GuestButton, isExtension, Modal, TextQR, Ticket } from './codes';
import { Transfer } from './Transfer';
import './app.css';

const guestInvite = document.querySelector<HTMLMetaElement>('meta[name=airbridge-invite]')?.content || '';
type Screen = 'home'|'join'|'invite'|'reply'|'starting'|'connecting'|'verify'|'transfer';
type Dialog = 'rename'|'help'|'qr'|'leave'|null;

function defaultName() {
  const agent = navigator.userAgent;
  if (/Android/.test(agent)) return 'Android';
  if (/iPhone|iPod/.test(agent)) return 'iPhone';
  if (/iPad/.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints>1)) return 'iPad';
  if (/Macintosh/.test(agent)) return 'Mac';
  if (/Windows/.test(agent)) return 'Windows PC';
  if (/CrOS/.test(agent)) return 'Chromebook';
  return /Linux/.test(agent) ? 'Linux PC' : 'My device';
}

function Clock({until}:{until:number}) {
  const [seconds,setSeconds] = useState(Math.max(0,Math.ceil((until-Date.now())/1000)));
  useEffect(()=>{
    const handle = setInterval(()=>setSeconds(Math.max(0,Math.ceil((until-Date.now())/1000))),1000);
    return ()=>clearInterval(handle);
  },[until]);
  return <small className="clock"><Clock3/>{Math.floor(seconds/60)}:{String(seconds%60).padStart(2,'0')} left</small>;
}

function App() {
  const [screen,setScreen] = useState<Screen>(guestInvite?'join':'home');
  const [dialog,setDialog] = useState<Dialog>(null);
  const [name,setName] = useState(defaultName);
  const [draft,setDraft] = useState(name);
  const [theme,setTheme] = useState(()=>matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light');
  const [peer,setPeer] = useState('');
  const [verified,setVerified] = useState(false);
  const [digits,setDigits] = useState('');
  const [code,setCode] = useState('');
  const [until,setUntil] = useState(0);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [items,setItems] = useState<Item[]>([]);
  const [notes,setNotes] = useState<Note[]>([]);
  const pair = useRef<Pair|null>(null);
  const session = useRef<Session|null>(null);
  const pending = items.some(i=>i.state==='moving' || i.state==='offered' || i.url);
  const [downloads,setDownloads] = useState<Item[]>([]);
  useEffect(()=>{document.documentElement.dataset.theme = theme},[theme]);
  useEffect(()=>{
    if (verified && peer) setScreen('transfer');
  },[verified,peer]);
  useEffect(()=>{
    const unload = (e:BeforeUnloadEvent) => {
      if (pending || downloads.length) {e.preventDefault();e.returnValue=true;}
    };
    const close = () => {session.current?.close();pair.current?.close()};
    window.addEventListener('beforeunload',unload);
    window.addEventListener('pagehide',close);
    return ()=>{window.removeEventListener('beforeunload',unload);window.removeEventListener('pagehide',close)};
  },[pending,downloads]);

  function reset(message='') {
    const old = session.current;
    session.current = null;
    if (old) {
      const files = old.takeDownloads();
      if (files.length) setDownloads(prev=>[...prev,...files]);
      old.close();
    }
    pair.current?.close();
    pair.current = null;
    setScreen('home');setError(message);setDialog(null);setPeer('');setDigits('');setCode('');
    setVerified(false);setItems([]);setNotes([]);setBusy(false);
  }

  function makePair() {
    const connection = new Pair({
      ready:(channel,key)=>{
        if (pair.current!==connection) return;
        setDigits(key);setScreen('verify');setBusy(false);setError('');setDialog(null);
        session.current = new Session(channel,{
          accepted:setPeer,
          update:item=>setItems(old=>[item,...old.filter(x=>x.id!==item.id)]),
          note:note=>setNotes(old=>[...old.slice(-199),note]),
          problem:setError,
          disconnect:()=>reset('The other device sent invalid data. Pair again to retry.'),
        });
      },
      problem:message=>{if (pair.current===connection) reset(message)},
    });
    pair.current = connection;
    setUntil(Date.now()+INVITE_MS);
    return connection;
  }
  async function start(invite?:string) {
    if (busy) return;
    setError('');setBusy(true);
    let current:Pair|undefined;
    try {
      if (!window.RTCPeerConnection || !window.CompressionStream || !crypto.subtle) {
        throw Error('Open AirBridge in a current browser with WebRTC support. File previews cannot connect.');
      }
      const offer = invite ? await unpack(invite,'offer') : null;
      setScreen('starting');
      current = makePair();
      const ticket = offer ? await current.reply(offer) : await current.invite();
      if (pair.current!==current) return;
      setCode(ticket);setScreen(offer?'reply':'invite');
    } catch(e) {
      if (current && pair.current!==current) return;
      if (invite && !current) setError(errorText(e));
      else reset(errorText(e));
    } finally {if (!current || current===pair.current) setBusy(false);}
  }

  async function connect(raw:string) {
    const current = pair.current;
    if (!current || busy) return;
    setBusy(true);setError('');
    try {
      const reply = await unpack(raw,'answer');
      if (current!==pair.current) return;
      await current.connect(reply);
      if (current===pair.current && !session.current) setScreen('connecting');
    } catch(e) {if (current===pair.current)setError(errorText(e));}
    finally {if (current===pair.current)setBusy(false);}
  }
  function forgetDownload(item:Item) {
    if (item.url) URL.revokeObjectURL(item.url);
    setDownloads(prev=>prev.filter(f=>f!==item));
  }
  function cancel() { if (screen==='transfer') setDialog('leave');else reset(); }
  const connected = screen==='transfer';
  const close = ()=>setDialog(null);

  return <>
    <header>
      <div className="brand"><span><AirBridgeEmblem className="logo"/></span>AirBridge{!isExtension && <small>Guest</small>}</div>
      <div className="row tools">
        {!connected && <button className="name" title="Rename this device" onClick={()=>{setDraft(name);setDialog('rename')}}>
          <Laptop/><span dir="auto">{name}</span><Pencil/>
        </button>}
        <button className="icon" onClick={()=>setTheme(theme==='dark'?'light':'dark')} aria-label="Toggle theme">
          {theme==='dark'?<Sun/>:<Moon/>}
        </button>
        <button className="icon" aria-label="How to connect" onClick={()=>setDialog('help')}><CircleHelp/></button>
      </div>
    </header>
    <main className={connected?'live':''}>
      {screen!=='home' && <div className="bar">
        {connected?<><div className="status"><i/>Connected to <b dir="auto">{peer}</b></div>
          <button className="secondary compact" onClick={cancel}><Unplug/>Disconnect</button></>:
          <><button className="link" onClick={cancel}><ArrowLeft/>Back</button>
            {['invite','reply'].includes(screen) && <Clock until={until}/>}</>}
      </div>}
      {error && <div className="notice" role="alert"><CircleAlert/>{error}<button className="icon" aria-label="Dismiss" onClick={()=>setError('')}><X/></button></div>}
      {screen==='home' && <>
        <section className="panel hero">
          <div className="bridge" aria-hidden="true">
            <span><Laptop/></span><b/><span><ArrowRightLeft/></span><b/><span><Smartphone/></span>
          </div>
          <h1>Share over Wi-Fi</h1>
          <p>Send files, folders and text directly between two devices on the same network.</p>
          <div className="row center">
            <button className="primary" disabled={busy} onClick={()=>void start()}>Create invite<ArrowRight/></button>
            <button className="secondary" onClick={()=>{setError('');setScreen('join')}}><QrCode/>Join with code</button>
          </div>
        </section>
        <div className="below">
          <GuestButton/>
          <button className="link" onClick={()=>setDialog('qr')}><QrCode/>Share text by QR</button>
        </div>
      </>}
      {screen==='join' && <section className="panel narrow">
        <span className="badge"><Link2/></span>
        <h1>Join a device</h1>
        <p>{guestInvite?'Your invite is filled in. Join to create a reply code for the sender.':
          'On the other device, choose Create invite. Use its code here to generate a reply.'}</p>
        <CodeEntry initial={guestInvite} submit={value=>void start(value)} busy={busy}/>
      </section>}
      {(screen==='invite'||screen==='reply') && <section className="panel pairing">
        <Ticket code={code} reply={screen==='reply'}/>
        {screen==='invite'?<div>
          <h1>Pair a device</h1>
          <p>Open AirBridge on the other device and choose <b>Join with code</b>. Scan or paste your invite there.</p>
          <p>Bring the reply code back here.</p>
          <CodeEntry reply submit={value=>void connect(value)} busy={busy}/>
        </div>:<div>
          <h1>Return this code</h1>
          <p>On the device that created the invite, scan this QR or paste your reply code and select <b>Connect</b>.</p>
          <div className="waiting"><LoaderCircle className="spin"/>Waiting for the other device</div>
        </div>}
      </section>}
      {(screen==='starting'||screen==='connecting') && <section className="panel narrow middle">
        <LoaderCircle className="spin"/><h2>{screen==='starting'?'Preparing your code':'Connecting devices'}</h2>
        <p>Keep both tabs open on the same Wi-Fi network.</p>
      </section>}
      {screen==='verify' && <section className="panel narrow middle">
        <span className="badge"><ShieldCheck/></span><h1>Check both screens</h1>
        <p>Confirm only if the six digits match on both devices.</p>
        <div className="digits">{digits.slice(0,3)} {digits.slice(3)}</div>
        {verified ? <div className="waiting"><LoaderCircle className="spin"/>Waiting for confirmation</div>:
          <div className="row center">
            <button className="primary" onClick={()=>{try{session.current!.verify(name);setVerified(true)}catch(e){reset(errorText(e))}}}><Check/>Codes match</button>
            <button className="secondary" onClick={()=>reset()}>Cancel</button>
          </div>}
      </section>}
      {connected && session.current && <Transfer session={session.current} items={items} notes={notes} peer={peer}
        problem={setError} clear={kind=>setNotes(old=>old.filter(n=>n.kind!==kind))}
        remove={id=>{session.current?.release(id);setItems(old=>old.filter(item=>item.id!==id))}}/>}
      {downloads.length>0 && <section className="saved">
        <h3>Received in this tab</h3>
        <p>Save these files before closing the tab.</p>
        <div className="list">{downloads.map(item=><div className="transferRow" key={item.id}>
          <div className="transferInfo"><strong dir="auto">{item.name}</strong></div>
          <a className="secondary compact" href={item.url} download={item.name}>Download</a>
          <button className="icon" title="Remove" aria-label="Remove received file" onClick={()=>forgetDownload(item)}><X/></button>
        </div>)}</div>
      </section>}
    </main>
    <footer><LockKeyhole/>{connected?'Encrypted connection · Keep both tabs open':'Direct transfer · No cloud storage'}</footer>
    {dialog==='help' && <Modal title="How to connect" close={close}>
      <ol>
        <li>Use the same Wi-Fi and open AirBridge on each device. A guest can open the standalone HTML page instead.</li>
        <li>Choose <b>Create invite</b> on one device and <b>Join with code</b> on the other. Exchange the invite, then the reply.</li>
        <li>Use Scan QR inside AirBridge where available, or copy both codes privately. Confirm the matching digits on both screens.</li>
        <li>Choose files or share text. Keep both tabs open until the receiver has the files.</li>
      </ol>
      <p>If pairing fails, allow local network access and try a network where devices can reach each other. Guest Wi-Fi may block this.</p>
    </Modal>}
    {dialog==='qr' && <TextQR close={close}/>}
    {dialog==='rename' && <Modal title="Device name" close={close}>
      <form onSubmit={e=>{e.preventDefault();setName(draft.trim()||defaultName());close()}}>
        <p>The other device sees this name once you confirm the code.</p>
        <input className="input" autoFocus aria-label="Name" maxLength={40} value={draft} onChange={e=>setDraft(e.target.value)}/>
        <button className="primary full">Save name</button>
      </form>
    </Modal>}
    {dialog==='leave' && <Modal title="Disconnect devices?" close={close}>
      <p>Active transfers will stop. Chat and shared text will clear here. Completed downloads stay available in this tab.</p>
      <div className="row"><button className="primary" onClick={()=>reset()}>Disconnect now</button>
        <button className="secondary" onClick={close}>Stay connected</button></div>
    </Modal>}
  </>;
}

createRoot(document.getElementById('root')!).render(<App/>);
