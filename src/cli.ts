#!/usr/bin/env node

import { isTermux, resolveBrowser, sharedStorageHint, TERMUX_DEFAULTS } from './platform';
import './config/env';

import {
  command,
  flag,
  number,
  option,
  optional,
  restPositionals,
  run,
  string,
} from 'cmd-ts';
import { existsSync, readFileSync } from 'fs';
import { join, resolve as resolvePath } from 'path';
import { spawnSync } from 'child_process';
import puppeteer, { Page } from 'puppeteer';
import { delay } from './util/promise';
import { waitUntil } from './util/retry';
import { mkdir } from 'fs/promises';
import * as inquirer from 'inquirer';
import { cleanCourseTitle } from './course-title';
import {
  gotoChapter,
  isLaunchChapterUrl,
  restoreLaunchCurriculumPage,
  waitForChapterContent,
} from './wait-for-chapter-content';
import { saveLaunchCourseSite, courseSiteDir, chapterIdFromUrl } from './save-course';
import { OnlySpec, parseOnly, wholeModulesOfOnly } from './only-spec';
import {
  OUTLINE_CACHE_FILE,
  chaptersFromCache,
  entriesFromUrls,
  mergeOutlineCache,
  readOutlineCache,
  writeOutlineCache,
} from './outline-cache';
import { setWaitPolicy } from './wait-policy';
import {
  AGGRESSIVE_PATTERNS,
  blockUnneededResources,
  MEDIA_PATTERNS,
  TRACKER_PATTERNS,
} from './block-resources';
import { chromeLaunchArgs, extraChromeArgs } from './browser-args';
import { DEFAULT_RECYCLE_EVERY, DEFAULT_TABS, planTabs } from './memory';
import { DEFAULT_ASSET_OPTIONS } from './download-assets';
import { DEBUG_DIR } from './save-chapter-html';
import { removedFlagErrors } from './removed-flags';
import { login } from './login';
import { buildLaunchUrl, getChapterUrls } from './get-chapters';
import { log, setVerbosity, verbosity } from './ui/log';
import { printBanner } from './ui/banner';
import { c } from './ui/colors';
import { fmtMb, memText, monitor } from './ui/resource-monitor';

const { version } = JSON.parse(
  readFileSync(join(__dirname, '../package.json')).toString()
);

const cmd = command({
  name: 'ccna-dl',
  description:
    'CCNA Downloader\n' +
    '> Downloads courses from https://netacad.com/' +
    version,
  args: {
    urls: restPositionals({
      displayName: 'urls',
      type: string,
      description: 'The urls to the courses you want to download.',
    }),
    user: option({
      long: 'user',
      short: 'u',
      type: optional(string),
      description: 'Your login email/username (not needed with --validate).',
    }),
    password: option({
      long: 'password',
      short: 'p',
      type: optional(string),
      description: 'Your login password.',
    }),
    concurrency: option({
      long: 'concurrency',
      short: 'c',
      type: optional(number),
      description:
        'Páginas descargadas a la vez. Cursos "launch" (HTML offline): pestañas del navegador en paralelo, máximo 6; ' +
        `por defecto ${DEFAULT_TABS} (o menos si hay poca RAM libre). Cada pestaña puede usar ~1 GB; se avisa si no caben en la RAM libre.`,
    }),
    outDir: option({
      long: 'out-dir',
      short: 'o',
      type: string,
      defaultValue: () => '.',
      description: 'The directory, the item should be saved into.',
    }),
    only: option({
      long: 'only',
      type: optional(string),
      description:
        'Descarga solo parte del curso SIN sincronizar el curso entero (solo se lee esa parte del índice del curso; una sola sesión). ' +
        'Acepta un capítulo (--only 2.3), un módulo entero (--only 2), varios separados por coma (--only 2.1,2.3,5) y rangos (--only 2.1-2.4, --only 2-4). ' +
        'El índice y el resumen se mezclan con lo ya existente (el resto del curso no se toca). Combínalo con --force para rehacer solo lo pedido.',
    }),
    refreshOutline: flag({
      long: 'refresh-outline',
      description:
        'Con --only: ignora outline-cache.json y vuelve a leer el índice del curso (por defecto, si la caché del curso ya tiene lo pedido, no se escanea).',
    }),
    validate: flag({
      long: 'validate',
      description:
        'Valida OFFLINE (sin login) las descargas de --out-dir y escribe validation-report.md. No descarga nada.',
    }),
    retryFailed: flag({
      long: 'retry-failed',
      description:
        'Descarga solo los capítulos listados en descarga-fallos.json del curso (de la ejecución anterior).',
    }),
    force: flag({
      long: 'force',
      description:
        'Vuelve a descargar todo aunque el capítulo ya exista y esté verificado (por defecto se omiten).',
    }),
    assetConcurrency: option({
      long: 'asset-concurrency',
      type: optional(number),
      description: `Descargas simultáneas de recursos (imágenes, fuentes…) por capítulo (por defecto ${DEFAULT_ASSET_OPTIONS.concurrency}; ${TERMUX_DEFAULTS.assetConcurrency} en Termux).`,
    }),
    retries: option({
      long: 'retries',
      type: number,
      defaultValue: () => DEFAULT_ASSET_OPTIONS.retries,
      description: 'Reintentos con espera creciente para recursos y capítulos fallidos.',
    }),
    minWait: option({
      long: 'min-wait',
      type: optional(number),
      description:
        'Tiempo mínimo (ms) que el contenido de cada capítulo debe llevar cargado antes de guardarlo, además de las esperas por condición (spinner/skeleton fuera, DOM estable, red inactiva). Por defecto 1500 (500 con --fast).',
    }),
    fast: flag({
      long: 'fast',
      description:
        'Modo rápido (opt-in, menos seguro): esperas mínimas más cortas y bloquea también vídeo/audio y el gestor de etiquetas de Adobe en el navegador. Por defecto se prioriza que la captura sea correcta.',
    }),
    chapterTimeout: option({
      long: 'chapter-timeout',
      type: number,
      defaultValue: () => 300,
      description:
        'Segundos máximos por intento de capítulo; al agotarse se reinicia esa pestaña y se reintenta.',
    }),
    recycleEvery: option({
      long: 'recycle-every',
      type: optional(number),
      description:
        'Cada cuántos capítulos se cierra y reabre la pestaña de cada worker para liberar la memoria del navegador ' +
        `(0 = nunca; por defecto ${DEFAULT_RECYCLE_EVERY}; ${TERMUX_DEFAULTS.recycleEvery} en Termux). También se recicla antes si el heap de JS es alto o queda poca RAM libre.`,
    }),
    noVideos: flag({
      long: 'no-videos',
      description:
        'No activar los reproductores de vídeo ni descargar vídeos/subtítulos (solo se guarda el póster) y bloquear vídeo/audio en el navegador. Más rápido y ligero; una ejecución posterior sin esta opción solo repite los capítulos que tienen vídeos.',
    }),
    noAnimations: flag({
      long: 'no-animations',
      description:
        'No grabar las animaciones interactivas (Adobe Animate/CreateJS: canvas con botón play y barra). Por defecto se pulsa play y se graba cada una en un webm para verla sin conexión.',
    }),
    debugNetwork: flag({
      long: 'debug-network',
      description:
        'Depuración: guarda <curso>/debug/red-<capítulo>.json con las peticiones de red del capítulo y los componentes de animación detectados (sin cookies, cabeceras ni tokens). Úsalo con --only para un capítulo.',
    }),
    noBlockTrackers: flag({
      long: 'no-block-trackers',
      description:
        'No bloquear analítica/publicidad/seguimiento (Google Analytics, DoubleClick, Hotjar…) en el navegador.',
    }),
    debugScreenshot: flag({
      long: 'debug-screenshot',
      description: 'Depuración: guarda <curso>/debug/course.png (captura de la vista del curso tras el login).',
    }),
    verbose: option({
      long: 'verbose',
      short: 'v',
      type: number,
      defaultValue: () => 2,
      description:
        'Nivel de detalle de la salida (1-3): 1 = mínimo (barras, avisos, errores y resumen), 2 = normal (por defecto; resultado de cada capítulo), ' +
        '3 = detallado (login paso a paso, reintentos, omitidos, reciclado de pestañas, línea de memoria).',
    }),
    noBanner: flag({
      long: 'no-banner',
      description: 'No muestra el logo ASCII al iniciar.',
    }),
    noColor: flag({
      long: 'no-color',
      description: 'Sin colores (también con la variable de entorno NO_COLOR=1 o al redirigir la salida a un archivo).',
    }),
    noProgress: flag({
      long: 'no-progress',
      description: 'Sin barras ni spinners: solo líneas de texto (útil en logs; se hace solo si la salida no es una terminal).',
    }),
    browserPath: option({
      long: 'browser-path',
      type: optional(string),
      description:
        'Ruta del ejecutable de Chrome/Chromium a usar (también PUPPETEER_EXECUTABLE_PATH). En Termux se usa solo el Chromium del sistema.',
    }),
    debugHeadful: flag({
      long: 'debug-headful',
      description: 'Depuración: abre el navegador con ventana visible para ver lo que hace.',
    }),
  },
  handler: async (args) => {
    setVerbosity(args.verbose);
    if (!args.noBanner && verbosity() >= 2) printBanner(version);
    if (args.validate) {
      process.exitCode = runValidator(args.outDir);
      return;
    }
    if (!args.user) {
      log.error('Falta --user (tu correo/usuario de Netacad).');
      process.exitCode = 2;
      return;
    }
    const user: string = args.user;

    if (args.urls.length < 1) {
      log.error('Please specify at least one url leading to a course.');
      return;
    }
    const notLaunch = args.urls.filter((u) => !/\/launch\b/.test(u));
    if (notLaunch.length) {
      log.error(
        `Solo se admiten cursos "launch" (https://www.netacad.com/.../launch?id=…). La interfaz clásica (descarga a PDF) ya no existe y se quitó: ${notLaunch.join(', ')}`
      );
      process.exitCode = 2;
      return;
    }

    let password: string;
    if (args.password) {
      password = args.password;
    } else {
      password =
        process.env.PASSWORD ??
        (
          await inquirer.prompt({
            name: 'password',
            type: 'password',
          })
        ).password;
    }

    let onlySpec: OnlySpec | undefined;
    if (args.only) {
      try {
        onlySpec = parseOnly(args.only);
      } catch (e) {
        log.error(e instanceof Error ? e.message : String(e));
        process.exitCode = 2;
        return;
      }
    }

    setWaitPolicy({
      fast: args.fast,
      minWaitMs: args.minWait,
    });
    const blockPatterns = [
      ...(args.noBlockTrackers ? [] : TRACKER_PATTERNS),
      ...(args.noVideos ? MEDIA_PATTERNS : []),
      ...(args.fast ? AGGRESSIVE_PATTERNS : []),
    ];
    // pestañas en paralelo: por defecto min(2, las que caben en la RAM libre); entre 1 y 6
    if (args.concurrency !== undefined && Math.floor(args.concurrency) > 6) {
      log.warn(`--concurrency ${Math.floor(args.concurrency)} es demasiado alto para el modo HTML; se limita a 6 pestañas (Netacad puede limitar o bloquear muchas pestañas a la vez).`);
    }
    const termux = isTermux();
    if (termux && args.debugHeadful) {
      log.error('--debug-headful no funciona en Termux: Android no tiene pantalla X11 para la ventana del navegador. Quita la opción (el modo sin ventana funciona igual).');
      process.exitCode = 2;
      return;
    }
    const recycleEvery = args.recycleEvery ?? (termux ? TERMUX_DEFAULTS.recycleEvery : DEFAULT_RECYCLE_EVERY);
    const assetConcurrency = args.assetConcurrency ?? (termux ? TERMUX_DEFAULTS.assetConcurrency : DEFAULT_ASSET_OPTIONS.concurrency);
    const browserChoice = resolveBrowser(args.browserPath, process.env, termux);
    if (termux) {
      if (!browserChoice.path) {
        log.error('Termux: no se encontró Chromium. Instálalo con "pkg install x11-repo && pkg install chromium" o indica --browser-path.');
        process.exitCode = 2;
        return;
      }
      log.info(`Termux detectado: ${browserChoice.path} (${browserChoice.source}); modo bajo consumo (pestañas ${args.concurrency ?? TERMUX_DEFAULTS.concurrency}, reciclar cada ${recycleEvery}, recursos ${assetConcurrency}).`);
      const hint = sharedStorageHint(args.outDir);
      if (hint) log.warn(hint);
    } else if (browserChoice.path) {
      log.detail(`Navegador: ${browserChoice.path} (${browserChoice.source})`);
    }
    const plan = planTabs(args.concurrency ?? (termux ? TERMUX_DEFAULTS.concurrency : undefined));
    const tabs = plan.tabs;
    if (plan.warn) log.warn(plan.warn);
    else if (plan.auto) {
      log.info(`Subcapítulos en paralelo: ${tabs} (automático; RAM libre ~${(plan.freeMb / 1024).toFixed(1)} GB de ${(plan.totalMb / 1024).toFixed(1)} GB). Cambia con --concurrency.`);
    }

    const browser = await puppeteer.launch({
      headless: !args.debugHeadful,
      protocolTimeout: 600_000,
      executablePath: browserChoice.path,
      // la salida de error de Chromium (dbus, inotify…) no se muestra: dumpio queda en false
      dumpio: false,
      env: termux ? { ...process.env, DBUS_SESSION_BUS_ADDRESS: 'disabled:' } : process.env,
      args: [
        '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
        ...chromeLaunchArgs({ headful: args.debugHeadful, lowMemory: termux }),
        // flags extra opcionales (p. ej. un proxy): CHROME_EXTRA_ARGS="--proxy-server=http://host:puerto --disable-quic"
        ...extraChromeArgs(process.env.CHROME_EXTRA_ARGS),
      ],
    });
    // indicador de memoria: Node + árbol de procesos del Chrome de puppeteer, cada ~2 s
    monitor.start(browser.process()?.pid);

    try {
      for (const url of args.urls) {
        let urls: string[];
        let courseTitle: string;
        const sessionPage = await browser.newPage();
        sessionPage.setDefaultTimeout(120_000);
        sessionPage.setDefaultNavigationTimeout(90_000);

        try {
          await sessionPage.goto('https://www.netacad.com', {
            waitUntil: 'networkidle2',
          });
          log.detail('Going to Netacad.com');
          // La portada es una SPA: tras networkidle2 aún puede estar el cargador (.init-loader-wheel)
          // mientras termina Keycloak (3p-cookies) y GraphQL. Se espera al botón visible o al perfil.
          const homeState = await waitForHomeReady(sessionPage, 30_000);
          if (homeState === 'logged-in') {
            log.detail('Sesión ya iniciada');
          } else if (homeState === 'login') {
            log.detail('Login Button Found');
            log.detail('Requesting Login Page');
            await clickAndWaitForNav(sessionPage, '#netacad-login-button');
            await sessionPage
              .waitForSelector('input[name="username"]', { timeout: 20_000 })
              .catch(() => undefined);
            await login(sessionPage, user, password);
          } else {
            throw 'No Login Button Found';
          }
          // el nombre se pinta un poco después que el contenedor: se espera hasta 5 s a que tenga texto
          const studentName = await sessionPage
            .waitForFunction(
              () => {
                const el = document.querySelector('.headerProfileName--cqryb') as HTMLElement | null;
                const t = el ? (el.innerText || el.textContent || '').trim() : '';
                return t || false;
              },
              { timeout: 5000 }
            )
            .then((h) => h.jsonValue() as Promise<string>)
            .catch(() => '');
          if (studentName) log.step('Estudiante: ' + studentName);
          log.detail('Going to Course Page');
          log.detail(url);
          await sessionPage.goto(url, { waitUntil: 'networkidle2' });
          log.detail('Course Page Loaded');
          await waitUntil(
            async () =>
              !!(await sessionPage.$(
                '#course-outline, [class*="nodeList"], [class*="courseTitle"], iframe'
              )),
            5000,
            150
          );
          await dismissCookieBanner(sessionPage);

          if (/\/launch\b/.test(url) && !/\/launch\b/.test(sessionPage.url())) {
            log.info('La página salió del curso, volviendo a abrirlo…');
            await sessionPage.goto(url, { waitUntil: 'networkidle2' });
            await waitUntil(
              async () => !!(await sessionPage.$('#course-outline, [class*="nodeList"], iframe')),
              4000,
              150
            );
          }

          courseTitle = await getCourseTitle(sessionPage);
          log.step('Curso: ' + courseTitle);
          const isLaunchUrl = /\/launch\b/.test(url);
          const courseIdEarly = courseIdOf(url);
          const siteDir = courseIdEarly ? courseSiteDir(args.outDir, courseIdEarly, courseTitle) : undefined;
          if (args.debugScreenshot && siteDir) {
            await mkdir(join(siteDir, DEBUG_DIR), { recursive: true });
            await sessionPage.screenshot({ path: join(siteDir, DEBUG_DIR, 'course.png') });
          }

          let fromCache = false;
          urls = [];
          if (onlySpec && isLaunchUrl && courseIdEarly && siteDir && !args.refreshOutline) {
            const cache = await readOutlineCache(siteDir, courseIdEarly);
            const hit = chaptersFromCache(cache, onlySpec);
            if (cache && hit) {
              const base = sessionPage.url();
              urls = hit.map((e) => buildLaunchUrl(base, e.viewId, e.chapter));
              fromCache = true;
              log.info(
                `--only ${onlySpec.text}: ${urls.length} subcapítulo(s) tomados de ${OUTLINE_CACHE_FILE} (${cache.savedAt.slice(0, 10)}); no se vuelve a leer el índice del curso. Usa --refresh-outline para volver a leerlo.`
              );
            }
          }
          if (!fromCache) {
            const tScan = Date.now();
            urls = await getChapterUrls(sessionPage, { only: args.only });
            if (!args.only) log.info(`Índice del curso leído en ${((Date.now() - tScan) / 1000).toFixed(0)} s.`);
            if (isLaunchUrl && courseIdEarly && siteDir && urls.length > 0) {
              try {
                const prev = await readOutlineCache(siteDir, courseIdEarly);
                const found = entriesFromUrls(urls);
                const present = new Set(found.map((e) => Number(e.chapter.split('.')[0])));
                const cacheNow = mergeOutlineCache(prev, courseIdEarly, found, {
                  fullScan: !onlySpec,
                  wholeModules: onlySpec ? wholeModulesOfOnly(onlySpec).filter((m) => present.has(m)) : [],
                });
                await writeOutlineCache(siteDir, cacheNow);
              } catch (e) {
                log.warn(`No se pudo guardar ${OUTLINE_CACHE_FILE}: ${e instanceof Error ? e.message : e}`);
              }
            }
          }
          if (args.only) {
            log.info(`--only ${args.only} → ${urls.length} subcapítulo(s): ${urls.map((u) => chapterIdFromUrl(u)).join(', ') || '(ninguno)'}`);
          }

          if (urls.length === 0) {
            log.error(
              args.only
                ? `No se encontró ningún capítulo para --only "${args.only}" en el índice del curso.`
                : 'No hay URLs de capítulo para descargar.'
            );
            await sessionPage.close();
            process.exitCode = 1;
            continue;
          }
        } catch (e) {
          log.error(`Error en el curso ${url}:`, e);
          await sessionPage.close().catch(() => undefined);
          process.exitCode = 1;
          continue; // antes: return (abortaba también los demás cursos)
        }

        const launchCourse =
          urls.length > 0 && urls.every(isLaunchChapterUrl);

        const courseId = courseIdOf(url);
        if (!courseId) throw `No course id found in url: ${url}`;

        if (launchCourse) {
          await restoreLaunchCurriculumPage(sessionPage, url);
          await blockUnneededResources(sessionPage, blockPatterns);
          const newWorkerPage = async () => {
            const p = await browser.newPage();
            p.setDefaultTimeout(120_000);
            p.setDefaultNavigationTimeout(90_000);
            await blockUnneededResources(p, blockPatterns);
            return p;
          };

          // Ctrl+C: termina los capítulos en curso (escritura atómica), guarda índice y resumen.
          const abort = new AbortController();
          let sigints = 0;
          const onSigint = () => {
            sigints++;
            if (sigints === 1) {
              log.info(
                '\nCtrl+C: se terminan los capítulos en curso y se guardan índice y resumen… (Ctrl+C otra vez para salir ya)'
              );
              abort.abort();
            } else {
              process.exit(130);
            }
          };
          process.on('SIGINT', onSigint);
          let saved;
          try {
            saved = await saveLaunchCourseSite(sessionPage, urls, courseId, courseTitle, args.outDir, {
              courseUrl: url,
              resume: !args.force,
              retryFailed: args.retryFailed,
              partial: !!args.only,
              retries: Math.max(0, Math.floor(args.retries)),
              concurrency: tabs,
              recycleEvery: Math.max(0, Math.floor(recycleEvery)),
              videos: !args.noVideos,
              animations: !args.noAnimations,
              debugNetwork: args.debugNetwork,
              newPage: newWorkerPage,
              chapterTimeoutMs: Math.max(10, args.chapterTimeout) * 1000,
              signal: abort.signal,
              progressBar: !args.noProgress,
              prepareScrolls: true,
              prepareChapter: async (p, chapterUrl) => {
                await gotoChapter(p, chapterUrl);
                await dismissCookieBanner(p);
                await waitForChapterContent(p, chapterUrl); // incluye loaders/spinners, red, DOM estable y --min-wait
              },
              assetOpts: {
                ...DEFAULT_ASSET_OPTIONS,
                concurrency: Math.max(1, Math.floor(assetConcurrency)),
                retries: Math.max(0, Math.floor(args.retries)),
              },
            });
          } finally {
            process.off('SIGINT', onSigint);
          }
          await sessionPage.close().catch(() => undefined);
          if (saved.aborted) {
            process.exitCode = 130;
            break; // no se empiezan más cursos
          }
          continue;
        }

        log.error(`No es un curso "launch" (HTML offline): ${url}. La interfaz clásica de Netacad (descarga a PDF) ya no existe y se quitó.`);
        await sessionPage.close().catch(() => undefined);
        process.exitCode = 1;
      }
    } finally {
      const peak = monitor.peak();
      const last = monitor.sample();
      monitor.stop();
      await browser?.close();
      if (peak > 0) log.info(c.dim(`Memoria: pico ${fmtMb(peak)} (Node + Chrome) · al final ${memText(last)}`));
    }
  },
});

function courseIdOf(url: string): string | undefined {
  try {
    const id = new URL(url).searchParams.get('id');
    if (id) return id;
  } catch {
    // no es una URL
  }
  return url.match(/[0-9]+/)?.at(0);
}

/** Ejecuta scripts/validate-download.js (sin login, sin red) sobre outDir. */
function runValidator(outDir: string): number {
  const script = join(__dirname, '..', 'scripts', 'validate-download.js');
  if (!existsSync(script)) {
    log.error(`No se encontró el validador: ${script}`);
    return 2;
  }
  const root = resolvePath(outDir);
  log.info(`Validando descargas en ${root} (sin conexión)…`);
  const r = spawnSync(process.execPath, [script, '--root', root], { stdio: 'inherit' });
  return r.status ?? 2;
}

async function dismissCookieBanner(page: Page): Promise<void> {
  // Solo botones de aceptar cookies específicos. NO usar selectores genéricos
  // como [aria-label="Close"] porque coinciden con el botón de cerrar el curso.
  const selectors = [
    '#onetrust-accept-btn-handler',
    '#accept-recommended-btn-handler',
    '.onetrust-close-btn-handler',
  ];
  for (const selector of selectors) {
    try {
      const btn = await page.$(selector);
      if (btn) {
        await btn.click();
        // espera a que el banner desaparezca (máx. 800 ms, como antes), en vez de dormir fijo
        await waitUntil(
          async () => !(await page.$eval(selector, (el) => (el as HTMLElement).getClientRects().length > 0).catch(() => false)),
          800,
          100
        );
        await delay(150);
        return;
      }
    } catch {
      // ignore
    }
  }
}

const isContextGone = (e: unknown) =>
  /Execution context was destroyed|Cannot find context|Target closed|detached Frame|Session closed/i.test(String((e as Error)?.message ?? e));

/** Espera a la portada: botón de login visible ('login'), perfil ('logged-in') o nada ('none'). */
async function waitForHomeReady(page: Page, timeoutMs: number): Promise<'login' | 'logged-in' | 'none'> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const state = await page.evaluate(() => {
        if (document.querySelector('.headerProfileName--cqryb')) return 'logged-in';
        const b = document.querySelector('#netacad-login-button') as HTMLElement | null;
        if (b) {
          const r = b.getBoundingClientRect();
          const st = getComputedStyle(b);
          if (r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none') return 'login';
        }
        return 'none';
      });
      if (state !== 'none') return state as 'login' | 'logged-in';
    } catch (e) {
      if (!isContextGone(e)) throw e;
    }
    await delay(250);
  }
  return 'none';
}

/** Pulsa `selector` esperando la navegación que provoca (sin perderla ni fallar si no llega).
 * La SPA de Netacad re-renderiza la cabecera mientras termina de cargar: el botón puede quedar
 * desconectado o tapado justo al pulsarlo ("Node is either not clickable…"). Se reintenta con un
 * elemento recién buscado y, si hace falta, con un click() del DOM. */
async function clickAndWaitForNav(page: Page, selector: string): Promise<void> {
  const left = () => {
    try {
      return new URL(page.url()).hostname.includes('auth.netacad');
    } catch {
      return false;
    }
  };
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await delay(1000);
    if (left()) return;
    const nav = page
      .waitForNavigation({ waitUntil: 'networkidle2', timeout: 30_000 })
      .then(() => true)
      .catch(() => false);
    let clicked = false;
    try {
      const el = await page.waitForSelector(selector, { visible: true, timeout: 5000 });
      if (el) {
        await el.click();
        clicked = true;
      }
    } catch (e) {
      lastErr = e;
      if (!isContextGone(e) && !/not clickable|not an Element|detached|Waiting for selector/i.test(String(e))) throw e;
    }
    if (!clicked) {
      clicked = await page
        .evaluate((sel: string) => {
          const b = document.querySelector(sel) as HTMLElement | null;
          if (!b) return false;
          b.click();
          return true;
        }, selector)
        .catch(() => false);
    }
    if (!clicked) continue;
    if ((await nav) || left()) return;
  }
  if (left()) return;
  throw lastErr instanceof Error ? lastErr : `No se pudo pulsar ${selector}`;
}

async function getCourseTitle(page: Page): Promise<string> {
  const selectors = [
    'h1[class*="courseTitle"]',
    '[class*="courseNameContainer"] h1',
    '[class*="launchTopBar"] h1',
    'main#main-content h1',
    '.page-title',
  ];

  // El topbar puede tardar en renderizar; reintentamos unos segundos.
  for (let attempt = 0; attempt < 15; attempt++) {
    for (const selector of selectors) {
      const raw = await page
        .$eval(selector, (el) => {
          // el h1 lleva dentro la insignia de versión ("Ver.1.0") sin espacio: se toma solo el texto propio
          const own = Array.from(el.childNodes)
            .filter((n) => n.nodeType === 3)
            .map((n) => n.textContent || '')
            .join(' ')
            .trim();
          return own || (el as HTMLElement).innerText || el.textContent || '';
        })
        .catch(() => '');
      const title = cleanCourseTitle(raw);
      if (title && title.length > 1) return title;
    }
    await delay(1000);
  }

  return 'Unknown';
}

const argv = process.argv.slice(2);
const removed = removedFlagErrors(argv);
if (removed.length) {
  for (const m of removed) log.error(m);
  process.exitCode = 2;
} else {
  if ((argv.includes('--help') || argv.includes('-h')) && !argv.includes('--no-banner')) printBanner(version);
  run(cmd, argv);
}

