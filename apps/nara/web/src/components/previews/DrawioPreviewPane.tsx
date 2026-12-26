import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import pako from 'pako';
import { ChevronLeft, ChevronRight, Code2, Download, Maximize2, Minus, Plus, RotateCcw } from 'lucide-react';
import drawioCgzUrl from '../../assets/drawio/viewer.cgz?url';
import { useI18n } from '../../i18n';
import { useDarkTheme } from '../../mermaidDiagram';
import { FileGlyph } from '../FileGlyph';

function randomOpaqueToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    let hex = '';
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i]!.toString(16).padStart(2, '0');
    }
    return hex;
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

let cachedDrawioRuntime: string | null = null;
let drawioRuntimeInFlight: {
  promise: Promise<string>;
  controller: AbortController;
  consumers: number;
} | null = null;

export function resetDrawioRuntimeCacheForTests(): void {
  cachedDrawioRuntime = null;
  if (drawioRuntimeInFlight) {
    drawioRuntimeInFlight.controller.abort();
    drawioRuntimeInFlight = null;
  }
}

function acquireDrawioRuntime(signal: AbortSignal): Promise<string> {
  if (cachedDrawioRuntime !== null) return Promise.resolve(cachedDrawioRuntime);
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  if (!drawioRuntimeInFlight) {
    const controller = new AbortController();
    const entry = {
      controller,
      consumers: 0,
      promise: fetch(drawioCgzUrl, { signal: controller.signal })
        .then((res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.arrayBuffer();
        })
        .then((buf) => {
          if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          const js = pako.ungzip(new Uint8Array(buf), { to: 'string' });
          cachedDrawioRuntime = js;
          return js;
        }),
    };
    drawioRuntimeInFlight = entry;
    entry.promise.then(
      () => {
        if (drawioRuntimeInFlight === entry) drawioRuntimeInFlight = null;
      },
      () => {
        if (drawioRuntimeInFlight === entry) drawioRuntimeInFlight = null;
      },
    );
  }
  const entry = drawioRuntimeInFlight;
  entry.consumers += 1;
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.consumers -= 1;
      if (entry.consumers <= 0 && drawioRuntimeInFlight === entry) {
        drawioRuntimeInFlight = null;
        entry.controller.abort();
      }
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (js) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(js);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export function looksLikeDrawioXml(source: string): boolean {
  const trimmed = source.trim();
  if (!trimmed) return false;
  return /<(?:mxfile|mxGraphModel|diagram)\b/i.test(trimmed) || (/<svg\b/i.test(trimmed) && /\bcontent=/i.test(trimmed));
}

export function buildDrawioPreviewSrcDoc(
  xml: string,
  runtimeJs: string,
  dark: boolean,
  bridgeToken: string,
  cspNonce: string,
  toolbarLabels?: Readonly<Record<string, string>>,
): string {
  const surfaceBg = dark ? '#1e1a2e' : '#fbfafe';
  const csp = `default-src 'none'; script-src 'nonce-${cspNonce}'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; frame-src 'none'; base-uri 'none'`;
  const optionsJson = JSON.stringify({
    xml,
    nav: true,
    resize: true,
    lightbox: false,
    toolbar: 'layers',
    'dark-mode': dark ? 'dark' : 'light',
    'check-visible-state': false,
  }).replace(/</g, '\\u003c');
  const labelsJson = JSON.stringify(toolbarLabels ?? {}).replace(/</g, '\\u003c');
  const safeRuntimeJs = runtimeJs.replace(/<\/script/gi, '<\\/script');
  const safeToken = JSON.stringify(bridgeToken);
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>html,body{margin:0;padding:0;width:100%;height:100%;background:${surfaceBg};overflow:auto}#diagram-wrap{display:flex;align-items:center;justify-content:center;min-height:100%;padding:20px;box-sizing:border-box}#diagram{max-width:100%}</style><script nonce="${cspNonce}">var mxLoadResources=false;var mxLoadStylesheets=false;window.MathJax={};window.onDrawioViewerLoad=function(){};</script><script nonce="${cspNonce}">${safeRuntimeJs}</script></head><body><div id="diagram-wrap"><div id="diagram" class="mxgraph"></div></div><script nonce="${cspNonce}">(function(){var T=${safeToken},H=window.parent,L=${labelsJson},V=null,S='a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';if(window.mxResources&&window.mxResources.resources){for(var k in L){if(Object.prototype.hasOwnProperty.call(L,k)){window.mxResources.resources[k]=L[k];}}}function pageInfo(){return{page:V&&typeof V.currentPage==='number'?V.currentPage:0,pageCount:V&&V.diagrams&&typeof V.diagrams.length==='number'&&V.diagrams.length>0?V.diagrams.length:1};}function enhanceToolbar(){if(!V||!V.toolbar)return;var items=V.toolbar.querySelectorAll('[title]');for(var i=0;i<items.length;i+=1){var btn=items[i];if(btn.getAttribute('role')==='button')continue;btn.setAttribute('role','button');btn.setAttribute('tabindex','0');btn.addEventListener('keydown',function(ev){if(ev.key==='Enter'||ev.key===' '){ev.preventDefault();ev.currentTarget.click();}});}}window.addEventListener('message',function(e){if(e.source!==H)return;var d=e.data;if(!d||typeof d!=='object'||d.__naraDrawioCommand!==T||!V)return;if(d.cmd==='zoomIn'&&V.graph)V.graph.zoomIn();else if(d.cmd==='zoomOut'&&V.graph)V.graph.zoomOut();else if(d.cmd==='fit'&&V.graph){var b=V.graph.getGraphBounds&&V.graph.getGraphBounds(),s=(V.graph.view&&V.graph.view.scale)||1,tr=(V.graph.view&&V.graph.view.translate)||{x:0,y:0};if(b&&b.width>0&&b.height>0){var uw=b.width/s,uh=b.height/s,vw=Math.max(40,window.innerWidth-40),vh=Math.max(40,window.innerHeight-40),next=Math.max(0.05,Math.min(vw/uw,vh/uh,4));V.graph.view.scaleAndTranslate(next,-(b.x/s-tr.x),-(b.y/s-tr.y));}else if(V.graph.initialViewState){V.graph.view.scaleAndTranslate(V.graph.initialViewState.scale,V.graph.initialViewState.translate.x,V.graph.initialViewState.translate.y);}}else if(d.cmd==='prevPage'&&typeof V.selectPage==='function'){var p=pageInfo();if(p.page>0)V.selectPage(p.page-1);}else if(d.cmd==='nextPage'&&typeof V.selectPage==='function'){var n=pageInfo();if(n.page<n.pageCount-1)V.selectPage(n.page+1);}});document.addEventListener('click',function(e){var a=e.target&&e.target.closest&&e.target.closest('a[href]');if(a){e.preventDefault();}},true);window.addEventListener('keydown',function(e){if(e.key==='Escape'&&!e.defaultPrevented){H.postMessage({__naraDrawioPreview:T,kind:'escape'},'*');return;}if(e.key!=='Tab'||e.defaultPrevented)return;var list=Array.prototype.slice.call(document.querySelectorAll(S)).filter(function(el){return el.offsetParent!==null||el===document.activeElement;});var active=document.activeElement;if(list.length===0){e.preventDefault();H.postMessage({__naraDrawioPreview:T,kind:'tab',shiftKey:e.shiftKey},'*');return;}if(e.shiftKey&&(active===list[0]||active===document.body||active===document.documentElement)){e.preventDefault();H.postMessage({__naraDrawioPreview:T,kind:'tab',shiftKey:true},'*');}else if(!e.shiftKey&&active===list[list.length-1]){e.preventDefault();H.postMessage({__naraDrawioPreview:T,kind:'tab',shiftKey:false},'*');}});try{var el=document.getElementById('diagram');el.setAttribute('data-mxgraph',JSON.stringify(${optionsJson}));if(!window.GraphViewer||typeof window.GraphViewer.createViewerForElement!=='function'){H.postMessage({__naraDrawioPreview:T,kind:'error'},'*');return;}var settled=false;window.GraphViewer.createViewerForElement(el,function(viewer){settled=true;V=viewer||null;if(!viewer){H.postMessage({__naraDrawioPreview:T,kind:'error'},'*');return;}enhanceToolbar();if(typeof viewer.addListener==='function'){viewer.addListener('graphChanged',function(){enhanceToolbar();var info=pageInfo();H.postMessage({__naraDrawioPreview:T,kind:'page',page:info.page,pageCount:info.pageCount},'*');});}var info=pageInfo();H.postMessage({__naraDrawioPreview:T,kind:'ready',page:info.page,pageCount:info.pageCount},'*');});if(!settled){H.postMessage({__naraDrawioPreview:T,kind:'error'},'*');}}catch(_){H.postMessage({__naraDrawioPreview:T,kind:'error'},'*');}})();</script></body></html>`;
}

export interface DrawioPreviewPaneProps {
  active?: boolean;
  xml: string;
  fileName: string;
  onClose?: () => void;
  onBoundaryTab?: (shiftKey: boolean, frameEl: HTMLIFrameElement | null) => void;
  onViewSource?: () => void;
  onDownload: () => void;
  downloadDisabled: boolean;
}

export default function DrawioPreviewPane({
  active = true,
  xml,
  fileName,
  onClose,
  onBoundaryTab,
  onViewSource,
  onDownload,
  downloadDisabled,
}: DrawioPreviewPaneProps) {
  const { t, locale } = useI18n();
  const dark = useDarkTheme();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onBoundaryTabRef = useRef(onBoundaryTab);
  onBoundaryTabRef.current = onBoundaryTab;
  const [bridgeToken] = useState(randomOpaqueToken);
  const [cspNonce] = useState(randomOpaqueToken);
  const [runtimeJs, setRuntimeJs] = useState<string | null>(() => cachedDrawioRuntime);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(() =>
    looksLikeDrawioXml(xml) ? 'loading' : 'error',
  );
  const [pageState, setPageState] = useState<{ page: number; pageCount: number }>({ page: 0, pageCount: 1 });
  const [retryNonce, setRetryNonce] = useState(0);
  const [readyFor, setReadyFor] = useState<{
    xml: string;
    dark: boolean;
    retryNonce: number;
    locale: string;
  } | null>(null);
  const isReadyForCurrent =
    readyFor !== null &&
    readyFor.xml === xml &&
    readyFor.dark === dark &&
    readyFor.retryNonce === retryNonce &&
    readyFor.locale === locale;
  const shouldLoad = active || isReadyForCurrent;

  const sendViewerCommand = useCallback(
    (cmd: 'zoomIn' | 'zoomOut' | 'fit' | 'prevPage' | 'nextPage') => {
      iframeRef.current?.contentWindow?.postMessage({ __naraDrawioCommand: bridgeToken, cmd }, '*');
    },
    [bridgeToken],
  );

  const validXml = useMemo(() => looksLikeDrawioXml(xml), [xml]);
  const prevXmlRef = useRef(xml);
  const prevValidXmlRef = useRef(validXml);

  useEffect(() => {
    const changed = prevXmlRef.current !== xml;
    const wasValid = prevValidXmlRef.current;
    prevXmlRef.current = xml;
    prevValidXmlRef.current = validXml;
    if (changed && wasValid && validXml && shouldLoad && runtimeJs === null && status === 'error') {
      setRetryNonce((n) => n + 1);
    }
  }, [xml, validXml, shouldLoad, runtimeJs, status]);

  useEffect(() => {
    if (!shouldLoad) {
      if (readyFor !== null) setReadyFor(null);
      if (validXml && status !== 'loading') {
        setStatus('loading');
      }
    }
  }, [shouldLoad, readyFor, validXml, status]);

  useEffect(() => {
    if (!validXml) {
      setStatus('error');
      return;
    }
    if (!shouldLoad) return;
    if (runtimeJs !== null) return;
    setStatus('loading');
    const controller = new AbortController();
    void acquireDrawioRuntime(controller.signal).then(
      (js) => {
        if (!controller.signal.aborted) setRuntimeJs(js);
      },
      () => {
        if (controller.signal.aborted) return;
        setStatus('error');
      },
    );
    return () => {
      controller.abort();
    };
  }, [validXml, retryNonce, shouldLoad, runtimeJs]);

  const toolbarLabels = useMemo(
    () => ({
      previousPage: t('filePreview.pdfPrevPage'),
      nextPage: t('filePreview.pdfNextPage'),
      zoomOut: t('svgBlock.zoomOut'),
      zoomIn: t('svgBlock.zoomIn'),
      fit: t('svgBlock.fit'),
      layers: t('filePreview.drawioLayers'),
    }),
    [t],
  );

  const srcDoc = useMemo(() => {
    if (!shouldLoad || !runtimeJs || !validXml) return '';
    return buildDrawioPreviewSrcDoc(xml, runtimeJs, dark, bridgeToken, cspNonce, toolbarLabels);
  }, [shouldLoad, xml, validXml, runtimeJs, dark, bridgeToken, cspNonce, toolbarLabels]);

  useEffect(() => {
    if (!srcDoc) return;
    setStatus('loading');
    setPageState({ page: 0, pageCount: 1 });
    const onMessage = (event: MessageEvent) => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!event.source || event.source !== frameWin) return;
      const payload = event.data as {
        __naraDrawioPreview?: unknown;
        kind?: unknown;
        shiftKey?: unknown;
        page?: unknown;
        pageCount?: unknown;
      } | null;
      if (!payload || typeof payload !== 'object' || payload.__naraDrawioPreview !== bridgeToken) return;
      if (payload.kind === 'ready' || payload.kind === 'page') {
        const nextCount = typeof payload.pageCount === 'number' && payload.pageCount >= 1 ? payload.pageCount : 1;
        const nextPage =
          typeof payload.page === 'number' && payload.page >= 0 ? Math.min(payload.page, nextCount - 1) : 0;
        setPageState({ page: nextPage, pageCount: nextCount });
        if (payload.kind === 'ready') {
          setStatus('ready');
          setReadyFor({ xml, dark, retryNonce, locale });
        }
      } else if (payload.kind === 'error') {
        setReadyFor(null);
        setStatus('error');
      } else if (payload.kind === 'escape') onCloseRef.current?.();
      else if (payload.kind === 'tab') onBoundaryTabRef.current?.(Boolean(payload.shiftKey), iframeRef.current);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [srcDoc, bridgeToken, xml, dark, retryNonce, locale]);

  if (status === 'error') {
    return (
      <div className="nara-file-preview-status" role="status">
        <span className="nara-fp-empty-glyph" aria-hidden="true">
          <FileGlyph fileName={fileName} size={26} />
        </span>
        <span className="nara-fp-empty-name">{fileName}</span>
        <span className="nara-fp-empty-reason">{t('filePreview.drawioFailed')}</span>
        <div className="nara-fp-error-actions">
          {onViewSource && (
            <button type="button" className="nara-btn-secondary" onClick={onViewSource}>
              <Code2 size={14} aria-hidden="true" />
              <span>{t('filePreview.viewSource')}</span>
            </button>
          )}
          <button
            type="button"
            className="nara-btn-secondary"
            onClick={() => setRetryNonce((n) => n + 1)}
          >
            <RotateCcw size={14} aria-hidden="true" />
            <span>{t('remoteDesktop.retry')}</span>
          </button>
          <button
            type="button"
            className="nara-btn-secondary"
            onClick={onDownload}
            disabled={downloadDisabled}
            aria-label={t('composer.attachDownload', { name: fileName })}
          >
            <Download size={14} aria-hidden="true" />
            <span>{t('composer.attachDownload', { name: fileName })}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="nara-fp-drawio">
      <div className="nara-fp-drawio-stage">
        {srcDoc && (
          <iframe
            key={`${dark ? 'dark' : 'light'}-${retryNonce}`}
            ref={iframeRef}
            className="nara-fp-drawio-frame"
            title={fileName}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            srcDoc={srcDoc}
          />
        )}
        {status === 'loading' && (
          <div className="nara-fp-drawio-loading" role="status" aria-busy="true">
            <span className="nara-svg-loading-dot" aria-hidden="true" />
            <span>{t('filePreview.drawioLoading')}</span>
          </div>
        )}
      </div>
      {status === 'ready' && (
        <div className="nara-fp-viewer-footer">
          {pageState.pageCount > 1 && (
            <>
              <div className="nara-fp-viewer-group">
                <button
                  type="button"
                  className="nara-fp-viewer-btn"
                  disabled={pageState.page <= 0}
                  onClick={() => sendViewerCommand('prevPage')}
                  aria-label={t('filePreview.pdfPrevPage')}
                  title={t('filePreview.pdfPrevPage')}
                >
                  <ChevronLeft size={14} aria-hidden="true" />
                </button>
                <span className="nara-fp-viewer-counter" data-drawio-page-counter>
                  {`${pageState.page + 1} / ${pageState.pageCount}`}
                </span>
                <button
                  type="button"
                  className="nara-fp-viewer-btn"
                  disabled={pageState.page >= pageState.pageCount - 1}
                  onClick={() => sendViewerCommand('nextPage')}
                  aria-label={t('filePreview.pdfNextPage')}
                  title={t('filePreview.pdfNextPage')}
                >
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              </div>
              <span className="nara-fp-viewer-sep" aria-hidden="true" />
            </>
          )}
          <div className="nara-fp-viewer-group">
            <button
              type="button"
              className="nara-fp-viewer-btn"
              onClick={() => sendViewerCommand('zoomOut')}
              aria-label={t('svgBlock.zoomOut')}
              title={t('svgBlock.zoomOut')}
            >
              <Minus size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="nara-fp-viewer-btn"
              onClick={() => sendViewerCommand('fit')}
              aria-label={t('svgBlock.fit')}
              title={t('svgBlock.fit')}
            >
              <Maximize2 size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="nara-fp-viewer-btn"
              onClick={() => sendViewerCommand('zoomIn')}
              aria-label={t('svgBlock.zoomIn')}
              title={t('svgBlock.zoomIn')}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
