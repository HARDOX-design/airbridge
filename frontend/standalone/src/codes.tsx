import { useEffect, useRef, useState } from 'react';
import { Camera, Check, Copy, Download, Expand, QrCode, X, ArrowRight } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { exportGuest } from './guest.mjs';

// The guest document and packaged dashboard use the same bundle.
export const isExtension = document.documentElement.dataset.edition === 'standalone';
export const errorText = (error:unknown) => error instanceof Error ? error.message : 'Please try again.';

export function Modal({title,close,children}:{
  title:string; close:()=>void; children:React.ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return <dialog ref={ref} aria-label={title} onCancel={e=>{e.preventDefault(); close()}}>
    <div className="modalTitle"><h2>{title}</h2><button className="icon" aria-label="Close" onClick={close}><X/></button></div>
    {children}
  </dialog>;
}

export function CopyButton({value,label='Copy',small=false}:{value:string;label?:string;small?:boolean}) {
  const [copied,setCopied] = useState(false);
  const [manual,setManual] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(()=>setCopied(false),1800);
    } catch { setManual(true); }
  }
  return <>
    <button className={small?'icon':'secondary'} onClick={copy} aria-label={copied?'Copied':label} title={copied?'Copied':label}>
      {copied?<Check/>:<Copy/>}{!small && (copied?'Copied':label)}
    </button>
    {manual && <Modal title="Copy manually" close={()=>setManual(false)}>
      <p>Select the text and use your device’s Copy command.</p>
      <textarea readOnly autoFocus value={value} onFocus={e=>e.currentTarget.select()}/>
    </Modal>}
  </>;
}

export function GuestButton({offer=''}:{offer?:string}) {
  const [help,setHelp] = useState(false);
  const [error,setError] = useState('');
  if (!isExtension) return null;
  return <>
    <button className="link" onClick={()=>setHelp(true)}><Download/>{offer?'Invite a guest without the extension':'Get the guest page'}</button>
    {help && <Modal title={offer?'Invite a guest':'Share the guest page'} close={()=>setHelp(false)}>
      <p>{offer ? 'The invitation includes your active pairing code. Share it privately and keep this tab open.' :
        'The guest page is a reusable copy of AirBridge. It opens in a browser and works offline.'}</p>
      <ol>
        <li>Download the HTML file and send it to the other device using a method you trust.</li>
        <li>Open the file in a WebRTC browser that runs local HTML, such as desktop Chrome. A file preview won’t work.</li>
        <li>{offer ? 'Have the guest select Join, then scan or paste their reply here.' :
          'Create an invite here and select Join on the other device.'}</li>
      </ol>
      <button className="primary full" onClick={async()=>{try{await exportGuest(offer);setHelp(false)}catch(e){setError(errorText(e))}}}>
        <Download/>Download {offer?'invitation':'guest page'}
      </button>
      {error && <p role="alert">{error}</p>}
    </Modal>}
  </>;
}

type Detector = {detect:(image: HTMLVideoElement)=>Promise<{rawValue:string}[]>};
const Barcode = (window as Window & { BarcodeDetector?: {
  new(options:{formats:string[]}):Detector; getSupportedFormats:()=>Promise<string[]>
} }).BarcodeDetector;

function Scanner({onCode,close}:{onCode:(value:string)=>void;close:()=>void}) {
  const video = useRef<HTMLVideoElement>(null);
  const [error,setError] = useState('');
  useEffect(()=>{
    let stream:MediaStream | undefined;
    let timeout:ReturnType<typeof setTimeout>;
    let stopped = false;
    function stop() {
      stopped = true;
      clearTimeout(timeout);
      stream?.getTracks().forEach(track=>track.stop());
    }
    async function start() {
      try {
        const detector = new Barcode!({formats:['qr_code']});
        stream = await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'}},audio:false});
        if (stopped || !video.current) return stop();
        video.current.srcObject = stream;
        await video.current.play();
        async function read() {
          if (!video.current || stopped) return;
          try {
            const result = await detector.detect(video.current);
            if (stopped) return;
            const code = result.find(q=>q.rawValue.startsWith('AB2.'));
            if (code) { stop(); onCode(code.rawValue); return; }
            timeout = setTimeout(read,200);
          } catch { stop(); setError('Scanning is unavailable. Paste the pairing code instead.'); }
        }
        void read();
      } catch {
        stop();
        setError('Camera unavailable. Allow camera access or paste the code instead.');
      }
    }
    void start();
    return stop;
  },[]);
  return <Modal title="Scan an AirBridge code" close={close}>
    {error?<p role="alert">{error}</p>:<><video ref={video} muted playsInline/><p>Point the camera at the code on the other screen.</p></>}
  </Modal>;
}

export function CodeEntry({reply=false,submit,initial='',busy=false}:{
  reply?:boolean; submit:(code:string)=>void; initial?:string; busy?:boolean
}) {
  const [canScan,setCanScan] = useState(false);
  const [scanning,setScanning] = useState(false);
  const [value,setValue] = useState(initial);
  useEffect(()=>{
    if (Barcode && typeof navigator.mediaDevices?.getUserMedia === 'function') void Barcode.getSupportedFormats().then(
      formats => setCanScan(formats.includes('qr_code')), ()=>setCanScan(false));
  },[]);
  const label = reply?'Reply code':'Invite code';
  return <form className="codeEntry" onSubmit={e=>{e.preventDefault();if (!busy && value.trim())submit(value)}}>
    <label htmlFor="entry">{label}</label>
    <textarea id="entry" placeholder={'Paste the ' + label.toLowerCase() + ' starting with AB2.'}
      value={value} spellCheck="false" autoComplete="off" maxLength={9000} onChange={e=>setValue(e.target.value)}/>
    <div className="row">
      <button className="primary" disabled={!value.trim()||busy}>{busy?'Connecting…':reply?'Connect':'Join'}<ArrowRight/></button>
      {canScan && <button type="button" disabled={busy} className="secondary" onClick={()=>setScanning(true)}><Camera/>Scan QR</button>}
    </div>
    {scanning && <Scanner close={()=>setScanning(false)} onCode={text=>{setValue(text);setScanning(false);submit(text)}}/>}
  </form>;
}

export function Ticket({code,reply=false}:{code:string;reply?:boolean}) {
  const [large,setLarge] = useState(false);
  const label = reply?'Reply code':'Invite code';
  return <div className="ticket">
    <div className="tiny"><QrCode/>{label}</div>
    {code.length < 2080 && <button className="qr" aria-label="Enlarge QR code" onClick={()=>setLarge(true)}>
      <QRCodeSVG value={code} size={256} level="M" marginSize={4} boostLevel={false}/><Expand/>
    </button>}
    <CopyButton label={'Copy ' + label.toLowerCase()} value={code}/>
    {!reply && <GuestButton offer={code}/>}
    {large && <Modal title={label} close={()=>setLarge(false)}>
      <QRCodeSVG className="bigQr" value={code} size={500} level="M" marginSize={4} boostLevel={false}/>
    </Modal>}
  </div>;
}

export function TextQR({close}:{close:()=>void}) {
  const [text,setText] = useState('');
  const length = new TextEncoder().encode(text).length;
  return <Modal title="Share text by QR" close={close}>
    <p>Scan with a phone camera. Anyone who can see the code can read the text.</p>
    <textarea aria-label="Text to share" autoFocus placeholder="Type a note or paste a link" value={text} maxLength={1800}
      onChange={e=>setText(e.target.value)}/>
    {length>1800 ? <p role="alert">Shorten the text to fit the code.</p> :
      text.trim() && <QRCodeSVG className="bigQr" value={text} size={400} level="M" marginSize={4}/>}
  </Modal>;
}
