import { useEffect, useRef, useState } from 'react';
import { ArrowDownLeft, ArrowUpRight, Camera, Clipboard, Download, FileArchive, FileText,
  Folder, MessageCircle, Paperclip, Send, Trash2, Upload, Wifi, X } from 'lucide-react';
import { scanDataTransferItems, extractFilesFromList, type TraversedFile } from '../../src/utils/folderUpload';
import { prepare } from './files';
import { type Item, MAX_BLOB, type Note, picker, Session } from './session';
import { CopyButton, errorText } from './codes';

function bytes(n:number) {
  const unit = Math.min(4,Math.floor(Math.log(Math.max(1,n))/Math.log(1024)));
  return (n / Math.pow(1024,unit)).toLocaleString(undefined,{maximumFractionDigits:1}) +
    ' ' + ['B','KB','MB','GB','TB'][unit];
}

function TransferRow({item,session,remove,problem}:{
  item:Item; session:Session; remove:()=>void; problem:(message:string)=>void
}) {
  const {state,incoming,name,size,done,id,count,url} = item;
  const [picking,setPicking] = useState(false);
  async function accept(save:boolean) {
    try {
      setPicking(true);
      await session.accept(id, save);
    } catch(e) {
      if (!(e instanceof DOMException && e.name === 'AbortError')) problem(errorText(e));
    } finally { setPicking(false); }
  }
  const completed = state === 'complete';
  const active = state === 'moving' || state === 'offered';
  const percent = size ? Math.min(100, Math.round(done / size * 100)) : 0;
  const status = state === 'offered' ? (incoming?'Waiting for you':'Waiting for approval') :
    state === 'moving' ? (done===size?'Finishing…':(incoming?'Receiving ':'Sending ') + percent + '%') :
    completed ? (incoming ? url?'Ready to download':'Saved' : 'Delivered') : state[0].toUpperCase()+state.slice(1);
  return <div className="transferRow">
    <span className="fileIcon">{name.endsWith('.zip') ? <FileArchive/> : <FileText/>}</span>
    <div className="transferInfo">
      <strong title={name} dir="auto">{name}</strong>
      <div className="detail">{incoming?<ArrowDownLeft/>:<ArrowUpRight/>}{bytes(size)}
        {count > 1 && ' · ' + count + ' files'}<span className={completed?'success':''}>{status}</span></div>
      {state==='moving' && <progress aria-label={'Progress for '+ name} value={done} max={size||1}/>}
    </div>
    <div className="row actions">
      {incoming && state==='offered' && <>
        {picker && <button disabled={picking} className="primary compact" onClick={()=>void accept(true)}><Download/>Save as</button>}
        {size <= MAX_BLOB && <button className="secondary compact" disabled={picking} onClick={()=>void accept(false)}>Receive</button>}
        {!picker && size > MAX_BLOB && <small>Use desktop Chrome for files over 256 MB.</small>}
      </>}
      {active ? <button className="secondary compact" onClick={()=>session.cancel(item)}>
        {state==='offered' && incoming?'Decline':'Cancel'}</button> :
        <>
          {url && <a className="primary compact" download={name} href={url}><Download/>Download</a>}
          <button aria-label={'Remove ' + name} title="Remove from this tab" className="icon" onClick={remove}><X/></button>
        </>}
    </div>
  </div>;
}

type Tab = 'files' | 'clip' | 'chat';
type Props = {
  peer:string; items:Item[]; session:Session; notes:Note[]; remove:(id:string)=>void;
  clear:(kind:Note['kind'])=>void; problem:(message:string)=>void;
};

export function Transfer({peer,session,items,notes,remove,clear,problem}:Props) {
  const [tab,setTab] = useState<Tab>('files');
  const [drag,setDrag] = useState(false);
  const [reading,setReading] = useState(false);
  const [draft,setDraft] = useState({chat:'',clip:''});
  const file = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const locked = reading || items.some(i=>!i.incoming && (i.state==='offered'||i.state==='moving'));
  const request = items.find(i=>i.incoming && i.state==='offered');
  const messages = notes.filter(note=>note.kind===tab);
  const [read,setRead] = useState({chat:0,clip:0});
  const unseen = (kind:Note['kind'])=>notes.some(n=>n.incoming && n.kind===kind && n.time>read[kind]);

  useEffect(()=>{folder.current?.setAttribute('webkitdirectory','')},[tab]);
  useEffect(()=>{
    if (tab!=='files') setRead(old=>({...old,[tab]:Date.now()}));
  },[tab,notes]);
  useEffect(()=>{if (tab==='chat') end.current?.scrollIntoView({block:'nearest'})},[tab,notes]);

  async function send(files:TraversedFile[]|Promise<TraversedFile[]>) {
    if (locked) return;
    setReading(true);
    try {
      const selection = await files;
      if (selection.length) session.offer(prepare(selection));
    } catch(e) { problem(errorText(e)); }
    finally {setReading(false);}
  }
  function picked(e:React.ChangeEvent<HTMLInputElement>) {
    if (e.target.files) void send(extractFilesFromList(e.target.files));
    e.target.value='';
  }

  const tabs = [['files', 'Files', Upload],['clip','Clipboard',Clipboard],['chat','Chat',MessageCircle]] as const;
  return <div className="transfer">
    <nav className="tabs" aria-label="Share">
      {tabs.map(([id,name,Icon])=><button key={id} aria-pressed={tab===id} onClick={()=>setTab(id)}><Icon/>{name}
        {tab !== id && (id==='files'?request:unseen(id)) && <i/>}
      </button>)}
    </nav>
    {request && tab!=='files' && <button className="notice" onClick={()=>setTab('files')}><FileText/>Incoming file · Review request</button>}
    {tab==='files' ? <>
      <section className={'drop'+(drag?' drag':'')} onDragOver={e=>{e.preventDefault();setDrag(!locked)}}
        onDragLeave={e=>{if (!e.currentTarget.contains(e.relatedTarget as Node))setDrag(false)}}
        onDrop={e=>{e.preventDefault();setDrag(false);if (!locked)void send(scanDataTransferItems(e.dataTransfer.items))}}>
        <span className="dropGlyph"><Wifi/></span>
        <h2>{reading?'Reading files…':drag?'Release to send':'Drop files here'}</h2>
        <p>Sending to <strong dir="auto">{peer}</strong>. Folders and multiple files travel as a ZIP.</p>
        <input ref={file} hidden type="file" multiple onChange={picked} aria-label="Choose files"/>
        <input ref={folder} hidden type="file" multiple onChange={picked} aria-label="Choose folder"/>
        <input ref={camera} hidden type="file" accept="image/*" capture="environment" onChange={picked} aria-label="Take a photo"/>
        <div className="row center">
          <button className="primary" disabled={locked} onClick={()=>file.current?.click()}><Paperclip/>Files</button>
          <button className="secondary" disabled={locked} onClick={()=>folder.current?.click()}><Folder/>Folder</button>
          <button className="secondary" disabled={locked} onClick={()=>camera.current?.click()}><Camera/>Photo</button>
        </div>
      </section>
      <div className="tableTitle"><h3>Transfers</h3><small>Current session</small></div>
      <div className="list">
        {items.length===0 && <p className="blank">Your sent and received files will appear here.</p>}
        {items.map(item=><TransferRow key={item.id} item={item} session={session} problem={problem} remove={()=>remove(item.id)}/>)}
      </div>
    </>:<section className="conversation">
      <div className="tableTitle"><h3>{tab==='chat'?'Chat with '+peer:'Shared clipboard'}</h3>
        {!!messages.length && <button className="link" onClick={()=>clear(tab)}><Trash2/>Clear here</button>}</div>
      <div className="messages">
        {!messages.length && <p className="blank">{tab==='clip'?'Only text you send here is shared. Use Copy to put a clip on your clipboard.':'Send the first message.'}</p>}
        {messages.map((note,index)=><div key={index} className={'note '+(note.incoming?'':'mine')}>
          <div className="detail">{note.incoming?peer:'You'} · {new Date(note.time).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}</div>
          <div className="bubble"><span dir="auto">{note.text}</span><CopyButton value={note.text} small/></div>
        </div>)}<div ref={end}/>
      </div>
      <form className="compose" onSubmit={e=>{
        e.preventDefault();
        if (!draft[tab].trim()) return;
        try {session.text(tab,draft[tab]);setDraft({...draft,[tab]:''})} catch(err){problem(errorText(err))}
      }}>
        <textarea maxLength={8000} aria-label={tab==='chat'?'Message':'Clipboard text'} placeholder={tab==='chat'?'Write a message':'Paste or type text to share'}
          value={draft[tab]} onChange={e=>setDraft({...draft,[tab]:e.target.value})} onKeyDown={e=>{
            if (e.key==='Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {e.preventDefault();e.currentTarget.form?.requestSubmit();}
          }}/>
        <button className="primary" disabled={!draft[tab].trim()} aria-label="Send"><Send/>Send</button>
      </form>
    </section>}
  </div>;
}
