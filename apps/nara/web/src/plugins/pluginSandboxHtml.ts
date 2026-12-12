import type { PluginPageAsset, PluginPageDocument } from '@cindy/device-link';
import {
  rewriteHtmlBundleToInlineHtml,
} from '../mcpApps/packageSrcdoc';
import type { LoadedPluginPageAssets } from './pluginClient';
import type { LoadedPluginSettingsAssets, PluginSettingsDocument } from './pluginSettingsClient';
import type { PluginSandboxTheme } from './pluginTheme';

export const PLUGIN_SANDBOX_BRIDGE_METHOD = 'cindy/plugin-bridge';

export const PLUGIN_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'";

export const PLUGIN_PAGE_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'";

function safeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

export function decodePluginAssetPath(pathname: string): string | undefined {
  if (!pathname || pathname.length > 256 * 12) return undefined;
  let segments: string[];
  try {
    segments = pathname.split('/').map((segment) => decodeURIComponent(segment));
  } catch {
    return undefined;
  }
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment.length > 64 ||
      segment === '.' ||
      segment === '..' ||
      segment.includes('/') ||
      segment.includes('\\') ||
      !/^[\p{L}\p{Nd}_][\p{L}\p{M}\p{Nd} ._-]*$/u.test(segment) ||
      /[. ]$|\p{Default_Ignorable_Code_Point}/u.test(segment)
    ) {
      return undefined;
    }
    const normalized = segment.normalize('NFKC').toUpperCase();
    if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]) *(?:\.|$)/.test(normalized)) {
      return undefined;
    }
  }
  const relative = segments.join('/');
  return relative.length <= 256 ? relative : undefined;
}

function randomNonce(): string {
  const bytes = new Uint8Array(8);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function insertAfterDoctype(html: string, snippet: string): string {
  const offset = html.startsWith('\ufeff') ? 1 : 0;
  const content = html.slice(offset);
  const doctype = /^\s*<!doctype\b[^>]*>/i.exec(content);
  if (doctype) {
    const pos = offset + doctype[0].length;
    return html.slice(0, pos) + snippet + html.slice(pos);
  }
  return html.slice(0, offset) + snippet + content;
}

function insertAtHeadStart(html: string, snippet: string): string {
  const offset = html.startsWith('\ufeff') ? 1 : 0;
  const content = html.slice(offset);
  const scan = /<!--[\s\S]*?-->|(<head\b[^>]*>)|(<html\b[^>]*>)|(<!doctype\b[^>]*>)/gi;
  let headEnd = -1;
  let htmlEnd = -1;
  let doctypeEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = scan.exec(content)) !== null) {
    if (match[1] && headEnd < 0) {
      headEnd = match.index + match[0].length;
      break;
    }
    if (match[2] && htmlEnd < 0) htmlEnd = match.index + match[0].length;
    if (match[3] && doctypeEnd < 0) doctypeEnd = match.index + match[0].length;
  }
  const at = headEnd >= 0 ? headEnd : htmlEnd >= 0 ? htmlEnd : doctypeEnd >= 0 ? doctypeEnd : 0;
  return html.slice(0, offset + at) + snippet + html.slice(offset + at);
}

function createGhostRefNormalizer(allowedHosts: readonly string[]): (rawRef: string) => string {
  const lowered = new Set(allowedHosts.filter(Boolean).map((h) => h.toLowerCase()));
  return (rawRef: string): string => {
    const trimmed = rawRef.trim();
    const match = /^cindy-ghost:\/\/([^/?#]+)(\/[^?#]*)?([?#][\s\S]*)?$/i.exec(trimmed);
    if (!match) return rawRef;
    const host = (match[1] ?? '').toLowerCase();
    if (!lowered.has(host)) return rawRef;
    const pathname = match[2] || '/';
    const suffix = match[3] || '';
    return `${pathname}${suffix}`;
  };
}

function collectRuntimeAssets(
  base64ByPath: Record<string, PluginPageAsset>,
): Record<string, PluginPageAsset> {
  return { ...base64ByPath };
}

function buildThemeCssVars(colors: Record<string, string>): string {
  return Object.entries(colors)
    .map(([key, value]) => `--${key}:${value}`)
    .join(';');
}

function extractNamespacedManifestId(pluginId: string): string | null {
  const match = /^_ns__[a-z0-9](?:[a-z0-9-]{0,126}[a-z0-9])?__([a-z0-9][a-z0-9-]{0,31})$/i.exec(
    pluginId.trim(),
  );
  return match?.[1] ?? null;
}

function collectAllowedGhostHosts(pluginId: string, manifestId?: string): string[] {
  const hosts = new Set<string>();
  const add = (value: string | null | undefined) => {
    const clean = value?.trim().toLowerCase();
    if (clean) hosts.add(clean);
  };
  add(pluginId);
  add(manifestId);
  add(extractNamespacedManifestId(pluginId));
  return [...hosts];
}

function buildPluginPageBootstrapScript(config: {
  pageId: string;
  pluginId: string;
  allowedHosts: string[];
  surface: string;
  entry: string;
  channels: string[];
  unreadAt?: number;
  assets: Record<string, PluginPageAsset>;
  theme: PluginSandboxTheme;
}): string {
  const json = safeJsonForInlineScript(config);
  const method = JSON.stringify(PLUGIN_SANDBOX_BRIDGE_METHOD);
  return `<script data-cindy-plugin-page>
(()=>{
'use strict';
const CFG=${json};
const BRIDGE_METHOD=${method};
const send=payload=>{
 try{window.parent.postMessage({jsonrpc:'2.0',method:BRIDGE_METHOD,params:{...payload,pageId:CFG.pageId}},'*');}catch{}
};
const pending=new Map();
const localRequests=new Map();
const channels=new Map();
const backListeners=new Set();
const lifecycleListeners=new Set();
const unreadListeners=new Set();
const receivedDeliveries=new Set();
let unreadVersion=typeof CFG.unreadAt==='number'?CFG.unreadAt:undefined;
let pendingRenderedVersion=undefined;
let active=false;
let reqSeq=0;
let delivered=0;
let closed=false;
document.documentElement.dataset.mobile='true';

const applyTheme=next=>{
 if(!next||typeof next!=='object')return;
 const scheme=next.theme==='dark'||next.dark===true?'dark':'light';
 const root=document.documentElement;
 root.dataset.theme=scheme;
 root.classList.toggle('dark',scheme==='dark');
 root.style.colorScheme=scheme;
 if(next.colors&&typeof next.colors==='object'){
  for(const[k,v] of Object.entries(next.colors)){
   if(typeof v==='string')root.style.setProperty('--'+k,v);
  }
 }
 window.dispatchEvent(new Event('cindy-theme-change'));
};
applyTheme(CFG.theme);

const localRequest=(type,key,value)=>new Promise((resolve,reject)=>{
 if(closed){reject(new Error('PLUGIN_PAGE_CLOSED'));return;}
 const id='local:'+(++reqSeq);
 const timer=setTimeout(()=>{
  localRequests.delete(id);
  reject(new Error('PLUGIN_DRAFT_UNCONFIRMED'));
 },5000);
 localRequests.set(id,{resolve,reject,timer});
 send({type,id,key,value});
});

const flushRenderedUnread=()=>{
 if(closed||!active||CFG.surface!=='panel'||!Number.isSafeInteger(pendingRenderedVersion)||pendingRenderedVersion!==unreadVersion)return;
 const v=pendingRenderedVersion;
 requestAnimationFrame(()=>{
  if(!closed&&active&&pendingRenderedVersion===v&&v===unreadVersion){
   pendingRenderedVersion=undefined;
   send({type:'content-rendered',seenAt:v});
  }
 });
};

try{
 Object.defineProperty(window,'cindyMobile',{
  configurable:false,
  value:Object.freeze({
   version:1,
   setNavigation:(canGoBack,title)=>send({type:'navigation',canGoBack:canGoBack===true,title:typeof title==='string'?title:undefined}),
   onBack:listener=>{backListeners.add(listener);return()=>backListeners.delete(listener);},
   onLifecycle:listener=>{lifecycleListeners.add(listener);return()=>lifecycleListeners.delete(listener);},
   onUnread:listener=>{
    unreadListeners.add(listener);
    if(Number.isSafeInteger(unreadVersion)){
     const v=unreadVersion;
     queueMicrotask(()=>{if(unreadListeners.has(listener)&&unreadVersion===v)listener(v);});
    }
    return()=>unreadListeners.delete(listener);
   },
   contentRendered:version=>{
    if(CFG.surface!=='panel'||!Number.isSafeInteger(version)||version!==unreadVersion)return;
    pendingRenderedVersion=version;
    flushRenderedUnread();
   },
   openTask:taskId=>send({type:'link',url:'cindy://sessions/'+encodeURIComponent(String(taskId))}),
   readDraft:key=>localRequest('draft:get',String(key)),
   writeDraft:(key,value)=>localRequest('draft:set',String(key),value),
  }),
 });
}catch{}

const ORIGIN='https://plugin.invalid';
const BASE=ORIGIN+'/'+CFG.entry;
const ALLOWED_HOSTS=new Set((Array.isArray(CFG.allowedHosts)?CFG.allowedHosts:[CFG.pluginId]).map(h=>String(h).toLowerCase()));
const normalizeVirtualUrl=value=>{
 const raw=value instanceof URL?value.href:typeof value==='string'?value:String(value);
 const url=new URL(raw,BASE);
 if(url.protocol==='cindy-ghost:'&&ALLOWED_HOSTS.has(url.host.toLowerCase())){
  return new URL(url.pathname+url.search+url.hash,ORIGIN+'/');
 }
 return url;
};
const pathFor=(value,from=BASE)=>{
 const url=from===BASE?normalizeVirtualUrl(value):new URL(String(value),from);
 if(url.origin!==ORIGIN&&!(url.protocol==='cindy-ghost:'&&ALLOWED_HOSTS.has(url.host.toLowerCase()))){
  throw new Error('PLUGIN_ORIGIN_DENIED');
 }
 return{path:decodeURIComponent(url.pathname.slice(1)),search:url.search||''};
};
const NativeRequest=typeof window.Request==='function'?window.Request:typeof Request==='function'?Request:undefined;
const isRequest=v=>Boolean(NativeRequest&&v instanceof NativeRequest);
if(NativeRequest){
 const normalizeRequestInput=input=>{
  if(input instanceof NativeRequest)return input;
  try{
   const url=normalizeVirtualUrl(input);
   if(url.origin===ORIGIN)return url.href;
  }catch{}
  return input;
 };
 class PluginRequest extends NativeRequest{
  constructor(input,init){
   super(normalizeRequestInput(input),init);
  }
 }
 try{Object.defineProperty(window,'Request',{value:PluginRequest,configurable:true,writable:true});}catch{try{window.Request=PluginRequest;}catch{}}
}

class PageBroadcastChannel extends EventTarget{
 constructor(name){
  super();
  const n=String(name);
  if(!CFG.channels.includes(n))throw new Error('PLUGIN_CHANNEL_UNAVAILABLE');
  this.name=n;
  this.onmessage=null;
  this._closed=false;
  let set=channels.get(n);
  if(!set){set=new Set();channels.set(n,set);}
  set.add(this);
 }
 postMessage(data){
  if(closed||this._closed)return;
  send({type:'post',channel:this.name,data});
 }
 close(){
  this._closed=true;
  channels.get(this.name)?.delete(this);
 }
}
try{Object.defineProperty(window,'BroadcastChannel',{value:PageBroadcastChannel});}catch{}

const decodeB64=b64=>{
 const bin=atob(b64);
 const out=new Uint8Array(bin.length);
 for(let i=0;i<bin.length;i+=1)out[i]=bin.charCodeAt(i);
 return out;
};

const bytesToB64=bytes=>{
 let bin='';
 for(let i=0;i<bytes.length;i+=0x8000){
  bin+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
 }
 return btoa(bin);
};

window.fetch=async(input,init)=>{
 const req=isRequest(input)?input:undefined;
 const rawUrl=typeof input==='string'?input:input instanceof URL?input.href:req?req.url:String(input);
 const parsed=pathFor(rawUrl);
 const method=(init?.method||req?.method||'GET').toUpperCase();
 if(parsed.path==='wake'){
  return new Response(JSON.stringify({ok:true}),{status:200,headers:{'content-type':'application/json'}});
 }
 const asset=CFG.assets[parsed.path];
 if(asset&&method==='GET'){
  return new Response(decodeB64(asset.base64),{status:200,headers:{'content-type':asset.mime}});
 }
 const rawBody=init?.body!==undefined?init.body:req&&method!=='GET'&&method!=='HEAD'&&req.body!==null?await req.text():undefined;
 if(rawBody!==undefined&&rawBody!==null&&typeof rawBody!=='string'){
  throw new Error('PLUGIN_BODY_UNSUPPORTED');
 }
 const parts=[];
 let offset=undefined;
 let revision=undefined;
 let resp;
 do{
  const id=String(++reqSeq);
  resp=await new Promise((resolve,reject)=>{
   if(closed){reject(new Error('PLUGIN_PAGE_CLOSED'));return;}
   const timer=setTimeout(()=>{
    pending.delete(id);
    reject(new Error('PLUGIN_REQUEST_UNCONFIRMED'));
   },30000);
   pending.set(id,{resolve,reject,timer});
   send({
    type:'fetch',
    id,
    path:'/'+parsed.path+parsed.search,
    method,
    ...(rawBody!=null?{body:rawBody}:{}),
    ...(offset!==undefined?{offset}:{}),
    ...(revision!==undefined?{revision}:{}),
   });
  });
  revision=resp.headers.get('x-cindy-revision')||undefined;
  parts.push(await resp.arrayBuffer());
  const next=resp.headers.get('x-cindy-next-offset');
  if(next&&Number(next)<=(offset??0))throw new Error('PLUGIN_RESPONSE_INVALID');
  offset=next?Number(next):undefined;
 }while(offset!==undefined);
 let bodyOut=null;
 if(![204,205,304].includes(resp.status)){
  if(parts.length===1){
   bodyOut=parts[0];
  }else{
   let total=0;
   for(const p of parts)total+=p.byteLength;
   const merged=new Uint8Array(total);
   let pos=0;
   for(const p of parts){merged.set(new Uint8Array(p),pos);pos+=p.byteLength;}
   bodyOut=merged;
  }
 }
 return new Response(bodyOut,{
  status:resp.status,
  headers:{'content-type':resp.headers.get('content-type')||'application/octet-stream'},
 });
};

try{
 window.open=url=>{
  if(typeof url==='string'&&url)send({type:'link',url});
  return null;
 };
}catch{}

window.addEventListener('message',event=>{
 if(event.source!==window.parent)return;
 const env=event.data;
 if(!env||typeof env!=='object'||env.jsonrpc!=='2.0'||env.method!==BRIDGE_METHOD)return;
 const message=env.params;
 if(!message||typeof message!=='object')return;
 if(Number.isSafeInteger(message.deliveryId)){
  if(receivedDeliveries.has(message.deliveryId))return;
  receivedDeliveries.add(message.deliveryId);
  if(receivedDeliveries.size>128)receivedDeliveries.delete(receivedDeliveries.values().next().value);
 }
 if(message.type==='back'){
  for(const fn of backListeners){try{fn();}catch{}}
 }else if(message.type==='lifecycle'){
  active=message.active===true;
  if(active)flushRenderedUnread();
  for(const fn of lifecycleListeners){try{fn(active);}catch{}}
 }else if(message.type==='draft:reply'){
  const waiter=localRequests.get(message.id);
  if(!waiter)return;
  localRequests.delete(message.id);
  clearTimeout(waiter.timer);
  if(message.error)waiter.reject(new Error('PLUGIN_DRAFT_UNCONFIRMED'));
  else waiter.resolve(message.value);
 }else if(message.type==='events'){
  if(message.unreadAt!==unreadVersion){
   unreadVersion=Number.isSafeInteger(message.unreadAt)?message.unreadAt:undefined;
   if(unreadVersion!==undefined){for(const fn of unreadListeners){try{fn(unreadVersion);}catch{}}}
  }
  for(const item of (Array.isArray(message.events)?message.events:[])){
   if(!Number.isSafeInteger(item.sequence)||item.sequence<=delivered)continue;
   delivered=item.sequence;
   for(const ch of [...(channels.get(item.channel)||[])]){
    if(ch._closed)continue;
    const ev=new MessageEvent('message',{data:item.data});
    try{ch.dispatchEvent(ev);}catch{}
    if(!ch._closed&&typeof ch.onmessage==='function'){
     try{ch.onmessage(ev);}catch{}
    }
   }
  }
  send({type:'events-ack',sequence:delivered});
 }else if(message.type==='theme'){
  applyTheme(message);
 }else if(message.type==='reply'){
  const waiter=pending.get(message.id);
  if(!waiter)return;
  pending.delete(message.id);
  clearTimeout(waiter.timer);
  if(message.error){
   waiter.reject(new Error('PLUGIN_REQUEST_UNCONFIRMED'));
  }else{
   const res=message.result;
   const headers={'content-type':res.mime||'application/octet-stream'};
   if(res.revision)headers['x-cindy-revision']=res.revision;
   if(res.nextOffset!==undefined)headers['x-cindy-next-offset']=String(res.nextOffset);
   waiter.resolve(new Response([204,205,304].includes(res.status)?null:decodeB64(res.base64||''),{status:res.status,headers}));
  }
 }
});

document.addEventListener('click',event=>{
 const link=event.target&&event.target.closest?event.target.closest('a[href]'):null;
 if(link){
  event.preventDefault();
  send({type:'link',url:link.getAttribute('href')});
 }
},true);

window.addEventListener('keydown',event=>{
 if(event.key==='Escape'&&!event.isComposing&&!event.repeat&&!event.ctrlKey&&!event.altKey&&!event.metaKey&&!event.shiftKey){
  const el=document.activeElement;
  const tag=el&&el.tagName?el.tagName.toUpperCase():'';
  if(tag!=='INPUT'&&tag!=='TEXTAREA'&&tag!=='SELECT'&&!(el&&el.isContentEditable)){
   try{window.parent.postMessage({type:'cindy:sandbox-escape'},'*');}catch{}
  }
 }
});

const seenSrc=new WeakMap();
const mediaEntriesByElement=new Map();
const revokeElementMediaUrl=(el,restoreOriginal=false)=>{
 const existing=mediaEntriesByElement.get(el);
 if(!existing)return;
 mediaEntriesByElement.delete(el);
 if(restoreOriginal&&el.getAttribute('src')===existing.blobUrl){
  el.setAttribute('src',existing.originalSrc);
 }
 try{URL.revokeObjectURL(existing.blobUrl);}catch{}
};
const revokeDetachedOrChangedMedia=()=>{
 for(const [el,entry] of [...mediaEntriesByElement.entries()]){
  const detached=!el.isConnected;
  const changed=el.getAttribute('src')!==entry.blobUrl;
  if(detached||changed){
   mediaEntriesByElement.delete(el);
   seenSrc.delete(el);
   if(detached&&!changed){
    el.setAttribute('src',entry.originalSrc);
   }
   try{URL.revokeObjectURL(entry.blobUrl);}catch{}
  }
 }
};
const setResolvedElementSrc=(el,nextSrc,trackedBlob)=>{
 revokeElementMediaUrl(el,false);
 seenSrc.delete(el);
 if(trackedBlob){
  mediaEntriesByElement.set(el,trackedBlob);
 }
 el.setAttribute('src',nextSrc);
 if(el.tagName==='SOURCE'&&el.parentElement&&typeof el.parentElement.load==='function'){
  try{el.parentElement.load();}catch{}
 }
};
const resolveDynamicMedia=()=>{
 if(closed)return;
 revokeDetachedOrChangedMedia();
 if(!document.body)return;
 for(const el of document.querySelectorAll('img[src],video[src],audio[src],source[src]')){
  const src=el.getAttribute('src')||'';
  if(!src||src.startsWith('data:')||src.startsWith('blob:')||seenSrc.get(el)===src)continue;
  seenSrc.set(el,src);
  let parsed;
  try{parsed=pathFor(src);}catch{continue;}
  const local=CFG.assets[parsed.path];
  if(local){
   setResolvedElementSrc(el,'data:'+local.mime+';base64,'+local.base64);
   continue;
  }
  const isImage=el.tagName==='IMG';
  void window.fetch(src).then(async r=>{
   if(!r.ok)throw new Error('PLUGIN_RESOURCE_UNAVAILABLE');
   const mime=(r.headers.get('content-type')||(isImage?'image/png':'application/octet-stream')).split(';')[0].trim();
   const buf=new Uint8Array(await r.arrayBuffer());
   if(!closed&&el.isConnected&&el.getAttribute('src')===src){
    if(isImage){
     setResolvedElementSrc(el,'data:'+mime+';base64,'+bytesToB64(buf));
    }else{
     const blobUrl=URL.createObjectURL(new Blob([buf],{type:mime}));
     setResolvedElementSrc(el,blobUrl,{blobUrl,originalSrc:src});
    }
   }
  }).catch(()=>send({type:'resource-error'}));
 }
};

let imgObserver=null;
const startImgObserver=()=>{
 resolveDynamicMedia();
 if(typeof MutationObserver==='undefined')return;
 imgObserver=new MutationObserver(resolveDynamicMedia);
 imgObserver.observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:['src']});
};

window.addEventListener('pagehide',()=>{
 closed=true;
 imgObserver?.disconnect();
 for(const entry of mediaEntriesByElement.values()){try{URL.revokeObjectURL(entry.blobUrl);}catch{}}
 mediaEntriesByElement.clear();
 for(const w of pending.values()){clearTimeout(w.timer);w.reject(new Error('PLUGIN_PAGE_CLOSED'));}
 pending.clear();
 for(const w of localRequests.values()){clearTimeout(w.timer);w.reject(new Error('PLUGIN_PAGE_CLOSED'));}
 localRequests.clear();
 backListeners.clear();
 lifecycleListeners.clear();
 unreadListeners.clear();
 channels.clear();
});

const signalReady=()=>{
 startImgObserver();
 setTimeout(()=>{if(!closed)send({type:'ready'});},0);
};
if(document.readyState==='loading'){
 document.addEventListener('DOMContentLoaded',signalReady,{once:true});
}else{
 signalReady();
}
})();
</script>`;
}

function buildPluginSettingsBootstrapScript(config: {
  pageId: string;
  pluginId: string;
  manifestId: string;
  entry: string;
  files: string[];
  assets: Record<string, PluginPageAsset>;
  theme: PluginSandboxTheme;
}): string {
  const json = safeJsonForInlineScript(config);
  const method = JSON.stringify(PLUGIN_SANDBOX_BRIDGE_METHOD);
  return `<script data-cindy-plugin-settings>
(()=>{
'use strict';
const CFG=${json};
const BRIDGE_METHOD=${method};
const sendRaw=payload=>{
 try{window.parent.postMessage({jsonrpc:'2.0',method:BRIDGE_METHOD,params:{settings:CFG.pageId,...payload}},'*');}catch{}
};

const blockedStorage=Object.freeze({
 getItem:()=>null,
 key:()=>null,
 length:0,
 setItem:()=>{throw new DOMException('Settings storage disabled','SecurityError');},
 removeItem:()=>{},
 clear:()=>{},
});
for(const name of ['localStorage','sessionStorage']){
 try{Object.defineProperty(window,name,{value:blockedStorage});}catch{}
}
for(const name of ['indexedDB','caches','Worker','SharedWorker','RTCPeerConnection']){
 try{Object.defineProperty(window,name,{value:undefined});}catch{}
}
for(const name of ['serviceWorker','credentials','clipboard']){
 try{Object.defineProperty(navigator,name,{value:undefined});}catch{}
}
try{navigator.sendBeacon=()=>false;}catch{}

const sensitiveValues=new Set();
const remember=value=>{
 if(typeof value!=='string'||!value)return;
 sensitiveValues.add(value);
 if(sensitiveValues.size>64)sensitiveValues.delete(sensitiveValues.values().next().value);
};
const containsSensitiveInput=data=>{
 document.querySelectorAll('input,textarea').forEach(node=>{
  if(node.type==='password'||/secret|token|api.?key|password/i.test((node.id||'')+' '+(node.name||''))){
   remember(node.value);
  }
 });
 const serialized=JSON.stringify(data);
 return [...sensitiveValues].some(v=>serialized.includes(JSON.stringify(v).slice(1,-1)));
};

const pending=new Map();
let seq=0;
let closed=false;
const sendCommand=(command,timeout=30000)=>{
 if(closed)return Promise.reject(new Error('PLUGIN_SETTINGS_CLOSED'));
 return new Promise((resolve,reject)=>{
  const id=++seq;
  const timer=setTimeout(()=>{
   pending.delete(id);
   reject(new Error('PLUGIN_SETTINGS_RESULT_UNKNOWN'));
  },timeout);
  pending.set(id,{resolve,reject,timer});
  sendRaw({id,command});
 });
};

const channels=new Map();
let subscriptions=Promise.resolve();

const applyTheme=theme=>{
 if(!theme||typeof theme!=='object')return;
 const dark=theme.dark===true||theme.theme==='dark';
 const root=document.documentElement;
 root.classList.toggle('dark',dark);
 root.dataset.theme=dark?'dark':'light';
 root.style.colorScheme=dark?'dark':'light';
 if(theme.colors&&typeof theme.colors==='object'){
  for(const[k,v] of Object.entries(theme.colors)){
   if(typeof v==='string')root.style.setProperty('--'+k,v);
  }
 }
 window.dispatchEvent(new Event('cindy-theme-change'));
};
applyTheme(CFG.theme);

window.addEventListener('message',event=>{
 if(event.source!==window.parent||closed)return;
 const env=event.data;
 if(!env||typeof env!=='object'||env.jsonrpc!=='2.0'||env.method!==BRIDGE_METHOD)return;
 const msg=env.params;
 if(!msg||typeof msg!=='object')return;
 if(msg.kind==='reply'){
  const work=pending.get(msg.id);
  if(!work)return;
  clearTimeout(work.timer);
  pending.delete(msg.id);
  if(msg.ok)work.resolve(msg.value);
  else work.reject(new Error(typeof msg.error==='string'&&msg.error?msg.error:'PLUGIN_SETTINGS_REQUEST_FAILED'));
 }else if(msg.kind==='events'){
  for(const item of (Array.isArray(msg.events)?msg.events:[])){
   for(const ch of [...(channels.get(item.channel)||[])])ch.deliver(item.data);
  }
 }else if(msg.kind==='theme'){
  applyTheme(msg.theme||msg);
 }else if(msg.kind==='refresh'){
  window.dispatchEvent(new Event('cindy-settings-refresh'));
  window.dispatchEvent(new Event('focus'));
 }
});

const ORIGIN='https://settings.cindy.invalid';
const BASE=ORIGIN+'/'+CFG.entry;
const ALLOWED_HOSTS=new Set([CFG.manifestId.toLowerCase(),CFG.pluginId.toLowerCase()]);
const urlFor=input=>{
 const raw=input instanceof URL?input.href:typeof input==='string'?input:String(input);
 const url=new URL(raw,BASE);
 if(url.protocol==='cindy-ghost:'&&ALLOWED_HOSTS.has(url.host.toLowerCase())){
  return new URL(url.pathname+url.search+url.hash,ORIGIN+'/');
 }
 if(url.origin!==ORIGIN){
  throw new Error('PLUGIN_SETTINGS_NETWORK_BLOCKED');
 }
 return url;
};
const NativeRequest=typeof window.Request==='function'?window.Request:typeof Request==='function'?Request:undefined;
const isRequest=v=>Boolean(NativeRequest&&v instanceof NativeRequest);
if(NativeRequest){
 const normalizeRequestInput=input=>{
  if(input instanceof NativeRequest)return input;
  try{
   const url=urlFor(input);
   if(url.origin===ORIGIN)return url.href;
  }catch{}
  return input;
 };
 class SettingsRequest extends NativeRequest{
  constructor(input,init){
   super(normalizeRequestInput(input),init);
  }
 }
 try{Object.defineProperty(window,'Request',{value:SettingsRequest,configurable:true,writable:true});}catch{try{window.Request=SettingsRequest;}catch{}}
}
const isApiPath=url=>/^\\/(kv|models|harnesses|app-context|agent-models|media-models|secrets|oauth|connections|wake)(\\/|$)/.test(url.pathname);
const decodeB64=b64=>{
 const bin=atob(b64);
 const out=new Uint8Array(bin.length);
 for(let i=0;i<bin.length;i+=1)out[i]=bin.charCodeAt(i);
 return out;
};

window.fetch=async(input,init)=>{
 const req=isRequest(input)?input:undefined;
 const url=urlFor(req?req.url:typeof input==='string'?input:input instanceof URL?input.href:String(input));
 const method=(init?.method||req?.method||'GET').toUpperCase();
 if(!isApiPath(url)){
  const key=decodeURIComponent(url.pathname.slice(1));
  const asset=CFG.assets[key];
  if(method!=='GET'||!asset){
   throw new Error('PLUGIN_SETTINGS_NETWORK_BLOCKED');
  }
  return new Response(decodeB64(asset.base64),{status:200,headers:{'content-type':asset.mime}});
 }
 const body=init?.body===undefined?(req&&method!=='GET'&&method!=='HEAD'&&req.body!==null?await req.text():undefined):init.body;
 if(body!==undefined&&body!==null&&typeof body!=='string'){
  throw new TypeError('String settings body required');
 }
 if(typeof body==='string'&&/^(\\/secrets\\/|\\/connections\\/|\\/oauth\\/)/.test(url.pathname)){
  try{
   const values=JSON.parse(body);
   if(values&&typeof values==='object'){
    for(const[k,v] of Object.entries(values)){
     if(url.pathname.startsWith('/secrets/')||/secret|token|password|api.?key/i.test(k))remember(v);
    }
   }
  }catch{}
 }
 const timeout=/^\\/oauth\\/[^/]+\\/connect$/.test(url.pathname)?330000:url.pathname.startsWith('/connections/')&&method!=='GET'?120000:30000;
 const result=await sendCommand({kind:'fetch',path:url.pathname+url.search,method,...(body==null?{}:{body})},timeout);
 const bytes=decodeB64(result.base64||'');
 return new Response([204,205,304].includes(result.status)?null:bytes,{
  status:result.status,
  headers:{'content-type':result.mime||'application/octet-stream'},
 });
};

class SettingsXHR extends EventTarget{
 constructor(){
  super();
  this.UNSENT=0;this.OPENED=1;this.HEADERS_RECEIVED=2;this.LOADING=3;this.DONE=4;
  this.readyState=0;this.status=0;this.statusText='';this.responseURL='';this.responseType='';
  this.response=null;this.timeout=0;this.withCredentials=false;this.upload=new EventTarget();
  this.onreadystatechange=null;this.onload=null;this.onerror=null;this.onabort=null;
  this.onloadend=null;this.onloadstart=null;this.onprogress=null;this.ontimeout=null;
  this._text='';this._method='GET';this._url='';this._mime='';this._gen=0;this._sent=false;
 }
 get responseText(){
  if(this.responseType&&this.responseType!=='text')throw new DOMException('Invalid response type','InvalidStateError');
  return this._text;
 }
 get responseXML(){return null;}
 _emit(name){const ev=new Event(name);if(typeof this['on'+name]==='function')this['on'+name](ev);this.dispatchEvent(ev);}
 _state(val){this.readyState=val;this._emit('readystatechange');}
 open(method,url,async=true,username,password){
  if(!async||username||password)throw new DOMException('Unsupported settings request','NotSupportedError');
  this._gen+=1;this._method=String(method).toUpperCase();this._url=urlFor(String(url)).href;
  this.status=0;this._text='';this.response=null;this._mime='';this._sent=false;this._state(1);
 }
 setRequestHeader(name){
  if(this.readyState!==1||!['content-type','accept'].includes(String(name).toLowerCase())){
   throw new DOMException('Unsupported settings header','NotSupportedError');
  }
 }
 getResponseHeader(name){return this.readyState>=2&&String(name).toLowerCase()==='content-type'?this._mime:null;}
 getAllResponseHeaders(){return this.readyState>=2?'content-type: '+this._mime+'\\r\\n':'';}
 overrideMimeType(mime){this._mime=String(mime);}
 send(body){
  if(this.readyState!==1||this._sent)throw new DOMException('Request not opened','InvalidStateError');
  this._sent=true;
  const gen=this._gen;
  const controller=new AbortController();
  let timedOut=false;
  const timer=this.timeout>0?setTimeout(()=>{
   if(gen!==this._gen)return;
   timedOut=true;controller.abort();this._gen+=1;this.status=0;this._state(4);this._emit('timeout');this._emit('loadend');
  },this.timeout):undefined;
  this._emit('loadstart');
  void window.fetch(this._url,{method:this._method,...(body==null?{}:{body}),signal:controller.signal}).then(async r=>{
   if(gen!==this._gen)return;
   this.status=r.status;this.statusText=r.statusText;this.responseURL=this._url;
   this._mime=this._mime||(r.headers.get('content-type')||'');
   this._state(2);this._state(3);
   const bytes=await r.arrayBuffer();
   if(gen!==this._gen)return;
   const text=new TextDecoder().decode(bytes);
   this._text=text;
   this.response=this.responseType==='json'?(()=>{try{return JSON.parse(text);}catch{return null;}})()
    :this.responseType==='arraybuffer'?bytes
    :this.responseType==='blob'?new Blob([bytes],{type:this._mime})
    :text;
   this._state(4);this._emit('progress');this._emit('load');this._emit('loadend');
  }).catch(()=>{
   if(gen!==this._gen||timedOut)return;
   this.status=0;this._state(4);this._emit('error');this._emit('loadend');
  }).finally(()=>clearTimeout(timer));
 }
 abort(){this._gen+=1;this.status=0;this._state(0);this._emit('abort');this._emit('loadend');}
}
SettingsXHR.UNSENT=0;SettingsXHR.OPENED=1;SettingsXHR.HEADERS_RECEIVED=2;SettingsXHR.LOADING=3;SettingsXHR.DONE=4;
try{window.XMLHttpRequest=SettingsXHR;}catch{}

class RemoteChannel extends EventTarget{
 constructor(name){
  super();
  this.name=String(name);
  this.onmessage=null;
  this.onmessageerror=null;
  this._closed=false;
  if(!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(this.name))throw new TypeError('Invalid channel');
  let group=channels.get(this.name);
  if(!group){group=new Set();channels.set(this.name,group);}
  group.add(this);
  subscriptions=subscriptions.catch(()=>{}).then(()=>sendCommand({kind:'subscribe',channels:[this.name]}));
  void subscriptions.catch(()=>this._error());
 }
 postMessage(data){
  if(this._closed)throw new DOMException('Channel closed','InvalidStateError');
  const copy=JSON.parse(JSON.stringify(data));
  if(containsSensitiveInput(copy))throw new DOMException('Credential values cannot use BroadcastChannel','SecurityError');
  void subscriptions.then(()=>sendCommand({kind:'post',channel:this.name,data:copy})).catch(()=>this._error());
 }
 close(){
  if(this._closed)return;
  this._closed=true;
  const group=channels.get(this.name);
  group?.delete(this);
  if(!group||group.size===0){
   channels.delete(this.name);
   subscriptions=subscriptions.catch(()=>{}).then(()=>sendCommand({kind:'unsubscribe',channel:this.name}));
   void subscriptions.catch(()=>{});
  }
 }
 deliver(data){
  if(this._closed)return;
  const ev=new MessageEvent('message',{data});
  if(typeof this.onmessage==='function'){try{this.onmessage(ev);}catch{}}
  if(!this._closed){try{this.dispatchEvent(ev);}catch{}}
 }
 _error(){
  if(this._closed)return;
  const ev=new MessageEvent('messageerror');
  if(typeof this.onmessageerror==='function'){try{this.onmessageerror(ev);}catch{}}
  if(!this._closed){try{this.dispatchEvent(ev);}catch{}}
 }
}
try{window.BroadcastChannel=RemoteChannel;}catch{}

try{
 window.open=url=>{
  if(typeof url==='string'&&url)sendRaw({kind:'link',url});
  return null;
 };
}catch{}

document.addEventListener('click',event=>{
 const link=event.target&&event.target.closest?event.target.closest('a[href]'):null;
 if(link){
  event.preventDefault();
  sendRaw({kind:'link',url:link.getAttribute('href')});
 }
},true);

window.addEventListener('keydown',event=>{
 if(event.key==='Escape'&&!event.isComposing&&!event.repeat&&!event.ctrlKey&&!event.altKey&&!event.metaKey&&!event.shiftKey){
  const el=document.activeElement;
  const tag=el&&el.tagName?el.tagName.toUpperCase():'';
  if(tag!=='INPUT'&&tag!=='TEXTAREA'&&tag!=='SELECT'&&!(el&&el.isContentEditable)){
   try{window.parent.postMessage({type:'cindy:sandbox-escape'},'*');}catch{}
  }
 }
});

let resizeObserver=null;
let mutationObserver=null;
let lastHeight=0;
const measureAndReport=()=>{
 if(closed)return;
 const de=document.documentElement;
 const b=document.body;
 let h=de?de.scrollHeight:0;
 if(b){
  const sy=window.scrollY||(de?de.scrollTop:0)||0;
  const rect=b.getBoundingClientRect();
  let bottom=rect.bottom+(parseFloat(getComputedStyle(b).marginBottom)||0);
  for(const kid of b.children){
   const kr=kid.getBoundingClientRect();
   if(kr.height<=0)continue;
   const kb=kr.bottom+(parseFloat(getComputedStyle(kid).marginBottom)||0);
   if(kb>bottom)bottom=kb;
  }
  h=Math.max(Math.ceil(sy+bottom),Math.ceil(b.scrollHeight));
 }
 if(h>0&&h!==lastHeight){
  lastHeight=h;
  sendRaw({kind:'resize',height:h});
 }
};

const startObservers=()=>{
 measureAndReport();
 if(typeof ResizeObserver!=='undefined'){
  resizeObserver=new ResizeObserver(measureAndReport);
  if(document.body)resizeObserver.observe(document.body);
  resizeObserver.observe(document.documentElement);
 }
 if(typeof MutationObserver!=='undefined'){
  mutationObserver=new MutationObserver(measureAndReport);
  mutationObserver.observe(document.documentElement,{subtree:true,childList:true,attributes:true,characterData:true});
 }
 setTimeout(()=>{if(!closed)sendRaw({kind:'ready'});},0);
};

window.addEventListener('load',measureAndReport);
if(document.readyState==='loading'){
 document.addEventListener('DOMContentLoaded',startObservers,{once:true});
}else{
 startObservers();
}

window.addEventListener('pagehide',()=>{
 closed=true;
 for(const w of pending.values()){clearTimeout(w.timer);w.reject(new Error('PLUGIN_SETTINGS_CLOSED'));}
 pending.clear();
 channels.clear();
 sensitiveValues.clear();
 resizeObserver?.disconnect();
 mutationObserver?.disconnect();
 try{window.name='';}catch{}
 document.querySelectorAll('input,textarea').forEach(node=>{try{node.value='';}catch{}});
},{once:true});
})();
</script>`;
}

export function preparePluginPageSrcdoc(
  doc: PluginPageDocument,
  assets: LoadedPluginPageAssets,
  theme: PluginSandboxTheme,
  opts?: { manifestId?: string },
): string {
  const allowedHosts = collectAllowedGhostHosts(doc.pluginId, opts?.manifestId);
  const rewritten = rewriteHtmlBundleToInlineHtml({
    entry: doc.entry,
    html: assets.entryHtml,
    files: assets.files,
    mimeByFile: assets.mimeByFile,
    nonce: randomNonce(),
    includeFetchShim: false,
    stripUnsafeHeadTags: true,
    normalizeRef: createGhostRefNormalizer(allowedHosts),
    decodePath: decodePluginAssetPath,
  });

  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(PLUGIN_PAGE_SANDBOX_CSP)}">`;
  const themeStyle = `<style data-cindy-plugin-theme>:root{color-scheme:${theme.theme};${buildThemeCssVars(theme.colors)}}html,body{margin:0;width:100%;max-width:100%;overflow-x:hidden;background:var(--panel-bg,var(--surface));color:var(--text-primary);font-family:Inter,system-ui,-apple-system,"Segoe UI",sans-serif;font-size:13px}*,*::before,*::after{box-sizing:border-box}</style>`;
  const bootstrap = buildPluginPageBootstrapScript({
    pageId: doc.pageId,
    pluginId: doc.pluginId,
    allowedHosts,
    surface: doc.surface,
    entry: doc.entry,
    channels: doc.channels,
    unreadAt: doc.unreadAt,
    assets: collectRuntimeAssets(assets.base64ByPath),
    theme,
  });

  let html = rewritten.html;
  html = insertAtHeadStart(html, bootstrap + themeStyle);
  html = insertAfterDoctype(html, cspMeta);
  return html;
}

export function preparePluginSettingsSrcdoc(
  doc: PluginSettingsDocument,
  assets: LoadedPluginSettingsAssets,
  theme: PluginSandboxTheme,
): string {
  const rewritten = rewriteHtmlBundleToInlineHtml({
    entry: doc.entry,
    html: assets.entryHtml,
    files: assets.files,
    mimeByFile: assets.mimeByFile,
    nonce: randomNonce(),
    includeFetchShim: false,
    stripUnsafeHeadTags: true,
    normalizeRef: createGhostRefNormalizer([doc.manifestId, doc.pluginId]),
    decodePath: decodePluginAssetPath,
  });

  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(PLUGIN_SANDBOX_CSP)}">`;
  const defaultsStyle = `<style data-cindy-settings-defaults>:root{color-scheme:${theme.theme};${buildThemeCssVars(theme.colors)}}html,body{margin:0;width:100%;max-width:100%;height:auto!important;min-height:0!important;overflow-x:hidden;background:var(--settings-theme-card-bg,var(--surface));color:var(--text-primary);font-family:Inter,system-ui,-apple-system,"Segoe UI",sans-serif;font-size:13px}*,*::before,*::after{box-sizing:border-box;min-width:0}input::placeholder,textarea::placeholder{color:var(--text-placeholder);opacity:.65}</style>`;
  const bootstrap = buildPluginSettingsBootstrapScript({
    pageId: doc.pageId,
    pluginId: doc.pluginId,
    manifestId: doc.manifestId,
    entry: doc.entry,
    files: doc.files.map((f) => f.path),
    assets: collectRuntimeAssets(assets.base64ByPath),
    theme,
  });

  let html = rewritten.html;
  html = insertAtHeadStart(html, bootstrap + defaultsStyle);
  html = insertAfterDoctype(html, cspMeta);
  return html;
}
