import type { Frame, Page } from 'puppeteer';

/**
 * Iframe con el contenido del capítulo dentro de la página "launch" de Netacad.
 *
 * Netacad usa al menos dos reproductores:
 *  - www.netacad.com/authoring-resources/index.html (CCNA y la mayoría de cursos)
 *  - www.netacad.com/content/<curso>/<versión>/index.html?xAPILaunchKey=…  (p. ej. CyberOps)
 *
 * Las funciones que se ejecutan en la página (page.evaluate) no pueden importar nada, así que
 * desde Node se marca el iframe elegido con CONTENT_FRAME_ATTR y en la página se localiza con
 * CONTENT_FRAME_SELECTOR (con authoring-resources como respaldo).
 */
export const CONTENT_FRAME_ATTR = 'data-ccna-content';
export const CONTENT_FRAME_SELECTOR = `iframe[${CONTENT_FRAME_ATTR}], iframe[src*="authoring-resources"]`;

const EXCLUDED_HOST = /(^|\.)(auth\.netacad\.com|doubleclick\.net|cookielaw\.org|onetrust\.com|googletagmanager\.com|google\.com|facebook\.com|webex\.com|youtube\.com|brightcove\.net)$/i;
const EXCLUDED_TITLE = /keycloak|onetrust|webex/i;

export type FrameCandidate = {
  /** URL del documento del iframe (o su atributo src). */
  url: string;
  /** Atributo title del elemento <iframe>. */
  title?: string;
  /** URL de la página que lo contiene (para comprobar mismo origen). */
  pageUrl?: string;
};

/**
 * Puntuación del candidato: 0 = no es el iframe de contenido; mayor = más seguro.
 * Pura (sin DOM) para poder probarla en Node.
 */
export function contentFrameScore(c: FrameCandidate): number {
  const title = (c.title || '').trim();
  if (EXCLUDED_TITLE.test(title)) return 0;
  let u: URL | null = null;
  try {
    u = c.url ? new URL(c.url, c.pageUrl || undefined) : null;
  } catch {
    u = null;
  }
  if (u && !/^https?:$/.test(u.protocol)) u = null; // about:blank, data:, chrome-error:
  if (u && EXCLUDED_HOST.test(u.hostname)) return 0;

  if (u) {
    if (/\/authoring-resources\//i.test(u.pathname)) return 4;
    if (u.searchParams.has('xAPILaunchKey') || /xAPILaunchKey=/i.test(u.search)) return 4;
    let sameOrigin = true;
    if (c.pageUrl) {
      try {
        sameOrigin = new URL(c.pageUrl).origin === u.origin;
      } catch {
        sameOrigin = true;
      }
    }
    if (sameOrigin && /^\/content\//i.test(u.pathname)) return 3;
  }
  if (/^course content$/i.test(title)) return 2;
  return 0;
}

export function isContentFrameCandidate(c: FrameCandidate): boolean {
  return contentFrameScore(c) > 0;
}

/** Iframe de contenido entre los marcos (Frame de puppeteer) de la página, sin tocar el DOM. */
export function pickContentFrameByUrl(page: Page): Frame | null {
  let best: Frame | null = null;
  let bestScore = 0;
  let pageUrl = '';
  try {
    pageUrl = page.url();
  } catch {
    /* sin URL */
  }
  for (const f of page.frames()) {
    if (f === page.mainFrame()) continue;
    let url = '';
    try {
      url = f.url();
    } catch {
      continue;
    }
    const s = contentFrameScore({ url, pageUrl });
    if (s > bestScore) {
      bestScore = s;
      best = f;
    }
  }
  return best;
}

/**
 * Busca el iframe de contenido y lo marca con CONTENT_FRAME_ATTR (quita la marca de los demás).
 * Devuelve true si hay uno. Nunca lanza (navegaciones en curso, contextos destruidos…).
 */
export async function markContentFrame(page: Page): Promise<boolean> {
  try {
    const handles = await page.$$('iframe');
    let pageUrl = '';
    try {
      pageUrl = page.url();
    } catch {
      /* sin URL */
    }
    let bestIdx = -1;
    let bestScore = 0;
    const infos: Array<{ src: string; title: string }> = [];
    for (let i = 0; i < handles.length; i++) {
      const info = await handles[i]
        .evaluate((el) => {
          const f = el as HTMLIFrameElement;
          let docUrl = '';
          try {
            docUrl = f.contentDocument ? f.contentDocument.URL : '';
          } catch {
            docUrl = '';
          }
          return { src: docUrl && docUrl !== 'about:blank' ? docUrl : f.src || '', title: f.title || f.getAttribute('aria-label') || '' };
        })
        .catch(() => ({ src: '', title: '' }));
      infos.push(info);
      const s = contentFrameScore({ url: info.src, title: info.title, pageUrl });
      if (s > bestScore) {
        bestScore = s;
        bestIdx = i;
      }
    }
    for (let i = 0; i < handles.length; i++) {
      const mark = i === bestIdx;
      await handles[i]
        .evaluate(
          (el, attr, on) => {
            if (on) el.setAttribute(attr, '1');
            else el.removeAttribute(attr);
          },
          CONTENT_FRAME_ATTR,
          mark
        )
        .catch(() => undefined);
    }
    await Promise.all(handles.map((h) => h.dispose().catch(() => undefined)));
    return bestIdx >= 0;
  } catch {
    return false;
  }
}
