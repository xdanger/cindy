import { withHostAppSdk } from '@cindy/maker-shared/mcp-app-sdk';
import {
  CINDY_COMPOSER_ATTACHMENT_SDK_PATH,
  CINDY_VIEW_STATE_REACT_SDK_PATH,
  CINDY_VIEW_STATE_SDK_PATH,
  HOST_APP_SDK_PATH,
  MCP_APP_RESOURCE_PRESENTED_SCRIPT,
  pluginAssetType,
  type McpAppDocument,
} from '@cindy/maker-shared/mcp-apps';
import type { BrowserViewPackage } from './viewPackage';

export interface McpAppThemeSnapshot {
  theme?: unknown;
  styles?: { variables?: Record<string, unknown> };
}

export interface PreparedSrcdocRender {
  mode: 'srcdoc';
  html: string;
}

export interface PreparedSwPackageRender {
  mode: 'sw-package';
  entryPath: string;
  htmlTemplate: string;
  viewTokenPlaceholder: string;
  csp: string;
  sdkFiles: Record<string, string>;
  assetFiles: Record<string, { bytes: Uint8Array; mimeType: string }>;
}

export type PreparedMcpAppRender = PreparedSrcdocRender | PreparedSwPackageRender;

const ESCAPE_FORWARD_SCRIPT = `<script data-cindy-escape>
window.addEventListener('keydown', (event) => {
  if (!event.defaultPrevented && event.key === 'Escape' && !event.isComposing && !event.repeat && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey) {
    parent.postMessage({ type: 'cindy:sandbox-escape' }, '*');
  }
});
</script>`;

function randomNonce(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let part = '';
    for (let j = 0; j < slice.length; j += 1) {
      part += String.fromCharCode(slice[j]!);
    }
    binary += part;
  }
  return btoa(binary);
}

function jsDataModuleUrl(source: string): string {
  return `data:text/javascript;base64,${encodeUtf8Base64(source)}`;
}

function buildThemeScript(context: McpAppThemeSnapshot): string {
  const variables = Object.fromEntries(
    Object.entries(context.styles?.variables ?? {}).filter(
      ([name, value]) =>
        name.startsWith('--color-') &&
        /^--[a-zA-Z0-9_-]+$/.test(name) &&
        typeof value === 'string',
    ),
  );
  const encoded = JSON.stringify({
    theme: context.theme === 'dark' || context.theme === 'light' ? context.theme : undefined,
    variables,
  }).replace(/</g, '\\u003c');
  return `<script data-cindy-theme>
(()=>{
const initial=${encoded};
const root=document.documentElement;
const both=()=>{
 const scheme=getComputedStyle(root).colorScheme.toLowerCase().split(/\\s+/);
 if(scheme.includes('light')&&scheme.includes('dark'))return true;
 return [...document.querySelectorAll('meta[name="color-scheme"]')].some(meta=>
  meta.getAttribute('content')?.toLowerCase().split(/\\s+/).includes('light')&&
  meta.getAttribute('content')?.toLowerCase().split(/\\s+/).includes('dark'));
};
const supportsBoth=both();
const colorName=/^--color-[a-zA-Z0-9_-]+$/;
const written=new Set();
const apply=context=>{
 if(!supportsBoth||(context?.theme!=='light'&&context?.theme!=='dark'))return;
 root.style.colorScheme=context.theme;
 for(const [name,value] of Object.entries(context.variables||{})){
  if(!name.startsWith('--color-')||!colorName.test(name)||typeof value!=='string')continue;
  if(!written.has(name)&&getComputedStyle(root).getPropertyValue(name).trim()!=='')continue;
  root.style.setProperty(name,value);
  written.add(name);
 }
};
const context={theme:initial.theme,variables:initial.variables};
apply(context);
addEventListener('message',event=>{
 if(event.source!==parent)return;
 const message=event.data;
 if(message?.jsonrpc==='2.0'&&message.method==='ui/notifications/host-context-changed'&&message.params){
  if(message.params.theme!==undefined)context.theme=message.params.theme;
  if(message.params.styles?.variables)Object.assign(context.variables,message.params.styles.variables);
  apply(context);
 }
});
})();
</script>`;
}

function buildHeadMarker(
  rawHtml: string,
  context: McpAppThemeSnapshot,
  reportDocumentLoad: boolean,
): string {
  let themeInjection = '';
  if (context.theme === 'light' || context.theme === 'dark') {
    const declared = new Set<string>();
    for (const match of rawHtml.matchAll(/color-scheme\s*:\s*([^;}"']+)/gi)) {
      for (const token of match[1]!.toLowerCase().split(/\s+/)) {
        if (token === 'light' || token === 'dark') declared.add(token);
      }
    }
    const metaTags = /<meta\b/gi;
    for (let match = metaTags.exec(rawHtml); match; match = metaTags.exec(rawHtml)) {
      const end = rawHtml.indexOf('>', match.index + match[0].length);
      if (end < 0) break;
      const tag = rawHtml.slice(match.index, end + 1);
      metaTags.lastIndex = end + 1;
      const name = tag.match(/\bname\s*=\s*["']color-scheme["']/i);
      const content = tag.match(/\bcontent\s*=\s*["']([^"']+)/i)?.[1];
      if (!name || !content) continue;
      for (const token of content.toLowerCase().split(/\s+/)) {
        if (token === 'light' || token === 'dark') declared.add(token);
      }
    }
    if (declared.size !== 1) {
      themeInjection = buildThemeScript(context);
    }
  }
  return (
    ESCAPE_FORWARD_SCRIPT +
    (reportDocumentLoad ? MCP_APP_RESOURCE_PRESENTED_SCRIPT : '') +
    themeInjection
  );
}

export function buildSrcdocMetaCsp(rawCsp: string, allowDataScripts: boolean): string {
  const directives = rawCsp
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^frame-ancestors\b/i.test(part));
  if (!allowDataScripts) return directives.join('; ');
  let updated = false;
  const next = directives.map((directive) => {
    if (!/^script-src\b/i.test(directive)) return directive;
    updated = true;
    return /\bdata:/i.test(directive) ? directive : `${directive} data:`;
  });
  if (!updated) next.push("script-src 'unsafe-inline' data:");
  return next.join('; ');
}

export function buildPackageHttpCsp(rawCsp: string): string {
  if (!rawCsp.trim()) return "default-src 'none'";
  if (/connect-src\b/i.test(rawCsp)) {
    return rawCsp.replace(/connect-src\s+[^;]*/i, (match) => {
      if (/'self'/i.test(match)) return match;
      return match.replace(/'none'/gi, '').trim().concat(" 'self'");
    });
  }
  return `${rawCsp}; connect-src 'self'`;
}

function prependMetaCsp(html: string, csp: string): string {
  const escaped = csp.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const trimmed = html.replace(/^\ufeff?/, '');
  const withoutDoctype = trimmed.replace(/^<!doctype\s+html[^>]*>/i, '');
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${escaped}">${withoutDoctype}`;
}

export function prepareMcpAppSrcdocRender(
  document: McpAppDocument,
  hostContext: McpAppThemeSnapshot,
  reportDocumentLoad = false,
): PreparedSrcdocRender {
  const nonce = randomNonce();
  const basePlaceholder = `https://sdk-${nonce}.cindy.invalid`;
  const sdk = document.sdk;
  const hasSdk = typeof sdk?.source === 'string' && sdk.source.length > 0;
  const viewState = sdk?.addons?.['cindy/view-state'];
  const composer = sdk?.addons?.['cindy/composer-attachment'];
  const hasViewState =
    hasSdk &&
    typeof viewState?.source === 'string' &&
    typeof viewState?.reactSource === 'string';
  const hasComposer = hasSdk && typeof composer?.source === 'string';
  const headMarker = buildHeadMarker(document.html, hostContext, reportDocumentLoad);

  let html: string;
  if (hasSdk) {
    const sdkUrl = `${basePlaceholder}${HOST_APP_SDK_PATH}`;
    const coreUrl = `${basePlaceholder}${CINDY_VIEW_STATE_SDK_PATH}`;
    const reactUrl = `${basePlaceholder}${CINDY_VIEW_STATE_REACT_SDK_PATH}`;
    const composerUrl = `${basePlaceholder}${CINDY_COMPOSER_ATTACHMENT_SDK_PATH}`;
    html = withHostAppSdk(
      document.html,
      sdkUrl,
      hasViewState || hasComposer
        ? {
            coreUrl,
            reactUrl,
            ...(hasComposer ? { composerUrl } : {}),
          }
        : undefined,
      headMarker,
    );
    html = html.replaceAll(sdkUrl, jsDataModuleUrl(sdk!.source));
    if (hasViewState) {
      html = html.replaceAll(coreUrl, jsDataModuleUrl(viewState!.source));
      html = html.replaceAll(reactUrl, jsDataModuleUrl(viewState!.reactSource));
    }
    if (hasComposer) {
      html = html.replaceAll(composerUrl, jsDataModuleUrl(composer!.source));
    }
  } else {
    html = `${headMarker}${document.html}`;
  }

  const metaCsp = buildSrcdocMetaCsp(document.csp, hasSdk);
  return {
    mode: 'srcdoc',
    html: prependMetaCsp(html, metaCsp),
  };
}

export function prepareMcpAppSwPackageRender(
  document: McpAppDocument,
  viewPackage: BrowserViewPackage,
  hostContext: McpAppThemeSnapshot,
  reportDocumentLoad = false,
): PreparedSwPackageRender {
  const nonce = randomNonce();
  const placeholderOrigin = `https://pkg-${nonce}.cindy.invalid`;
  const viewTokenPlaceholder = `__CINDY_SW_VIEW_TOKEN_${nonce}__`;
  const sdk = document.sdk;
  const hasSdk = typeof sdk?.source === 'string' && sdk.source.length > 0;
  const viewState = sdk?.addons?.['cindy/view-state'];
  const composer = sdk?.addons?.['cindy/composer-attachment'];
  const hasViewState =
    hasSdk &&
    typeof viewState?.source === 'string' &&
    typeof viewState?.reactSource === 'string';
  const hasComposer = hasSdk && typeof composer?.source === 'string';
  const headMarker = buildHeadMarker(viewPackage.html, hostContext, reportDocumentLoad);

  const sdkFiles: Record<string, string> = {};
  let htmlTemplate: string;
  if (hasSdk) {
    sdkFiles[HOST_APP_SDK_PATH] = sdk!.source;
    if (hasViewState) {
      sdkFiles[CINDY_VIEW_STATE_SDK_PATH] = viewState!.source;
      sdkFiles[CINDY_VIEW_STATE_REACT_SDK_PATH] = viewState!.reactSource;
    }
    if (hasComposer) {
      sdkFiles[CINDY_COMPOSER_ATTACHMENT_SDK_PATH] = composer!.source;
    }
    const prepared = withHostAppSdk(
      viewPackage.html,
      `${placeholderOrigin}${HOST_APP_SDK_PATH}`,
      hasViewState || hasComposer
        ? {
            coreUrl: `${placeholderOrigin}${CINDY_VIEW_STATE_SDK_PATH}`,
            reactUrl: `${placeholderOrigin}${CINDY_VIEW_STATE_REACT_SDK_PATH}`,
            ...(hasComposer ? { composerUrl: `${placeholderOrigin}${CINDY_COMPOSER_ATTACHMENT_SDK_PATH}` } : {}),
          }
        : undefined,
      headMarker,
    );
    htmlTemplate = prepared.replaceAll(placeholderOrigin, `/sandbox/views/${viewTokenPlaceholder}`);
  } else {
    htmlTemplate = `${headMarker}${viewPackage.html}`;
  }

  const assetFiles: Record<string, { bytes: Uint8Array; mimeType: string }> = {};
  for (const [relative, bytes] of viewPackage.files) {
    const mimeType = pluginAssetType(relative);
    if (!mimeType) throw new Error('MCP_APP_INVALID_VIEW_PACKAGE');
    assetFiles[relative] = { bytes, mimeType };
  }

  const encodedEntry = viewPackage.entry.split('/').map(encodeURIComponent).join('/');
  return {
    mode: 'sw-package',
    entryPath: `/__cindy/assets/${encodedEntry}`,
    htmlTemplate,
    viewTokenPlaceholder,
    csp: buildPackageHttpCsp(document.csp),
    sdkFiles,
    assetFiles,
  };
}
