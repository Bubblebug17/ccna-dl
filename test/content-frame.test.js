'use strict';
// Iframe de contenido: authoring-resources (CCNA) y reproductor xAPI /content/… (CyberOps).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { contentFrameScore, isContentFrameCandidate } = require('../lib/content-frame');
const { cleanCourseTitle } = require('../lib/course-title');
const { extraChromeArgs } = require('../lib/browser-args');

const PAGE = 'https://www.netacad.com/es/launch?id=2b15a4cb-4969-4ad3-b0fa-51e26bff7f77';

test('reconoce el iframe de contenido (authoring-resources, xAPI, /content/, "Course content")', () => {
  assert.ok(isContentFrameCandidate({ url: 'https://www.netacad.com/authoring-resources/index.html#/x', pageUrl: PAGE }));
  assert.ok(
    isContentFrameCandidate({
      url: 'https://www.netacad.com/content/cyberops/1.0/index.html?xAPILaunchKey=94d0&xAPILaunchService=https://www.netacad.com/adl/content/&lang=es-XL&moduleNumber=3#/courses/content/checkpoint3',
      pageUrl: PAGE,
    })
  );
  assert.ok(isContentFrameCandidate({ url: '/content/cyberops/1.0/index.html', pageUrl: PAGE }), 'ruta relativa /content/ del mismo origen');
  assert.ok(isContentFrameCandidate({ url: '', title: 'Course content', pageUrl: PAGE }), 'por el title');
  assert.ok(contentFrameScore({ url: 'https://www.netacad.com/authoring-resources/a.html' }) > contentFrameScore({ url: '', title: 'Course content' }));
});

test('descarta keycloak, doubleclick, onetrust, otros orígenes y about:blank', () => {
  const no = [
    { url: 'https://auth.netacad.com/auth/realms/skillsforall/protocol/openid-connect/login-status-iframe.html', title: 'keycloak-session-iframe' },
    { url: 'https://14152266.fls.doubleclick.net/activityi;src=1', title: '' },
    { url: '', title: 'onetrust-text-resize' },
    { url: 'about:blank', title: '' },
    { url: 'https://evil.example.com/content/x/index.html', title: '' },
    { url: 'https://www.netacad.com/es/dashboard', title: '' },
  ];
  for (const c of no) assert.ok(!isContentFrameCandidate({ ...c, pageUrl: PAGE }), JSON.stringify(c));
});

test('título del curso sin la versión pegada', () => {
  assert.strictEqual(cleanCourseTitle('CyberOps Associate - ANALISIS DE TRAFICO DE DATOS (5359) - T4FOVer.1.0'), 'CyberOps Associate - ANALISIS DE TRAFICO DE DATOS (5359) - T4FO');
  assert.strictEqual(cleanCourseTitle('CCNA: Redes Empresariales, Seguridad y Automatización Ver.7.02'), 'CCNA: Redes Empresariales, Seguridad y Automatización');
  assert.strictEqual(cleanCourseTitle('  Curso   sin versión '), 'Curso sin versión');
});

test('CHROME_EXTRA_ARGS', () => {
  assert.deepStrictEqual(extraChromeArgs('--proxy-server=http://127.0.0.1:8791  --disable-quic'), ['--proxy-server=http://127.0.0.1:8791', '--disable-quic']);
  assert.deepStrictEqual(extraChromeArgs(undefined), []);
  assert.deepStrictEqual(extraChromeArgs('basura --ok'), ['--ok']);
});

test('guarda un capítulo servido por el reproductor xAPI (/content/…/index.html)', async () => {
  const puppeteer = require('puppeteer');
  const { createFixture } = require('./fixture-server');
  const { saveChapterHtml } = require('../lib/save-chapter-html');
  const { DEFAULT_ASSET_OPTIONS } = require('../lib/download-assets');
  const fx = await createFixture();
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccna-xapi-'));
  try {
    const siteDir = path.join(tmp, 'curso');
    fs.mkdirSync(path.join(siteDir, 'chapters'), { recursive: true });
    const file = path.join(siteDir, 'chapters', '1.1.html');
    const page = await browser.newPage();
    await page.setViewport({ width: 1200, height: 900 });
    await page.goto(`${fx.base}/xapi1.html`, { waitUntil: 'networkidle2' });
    const res = await saveChapterHtml(page, file, siteDir, new Map(), '1', { ...DEFAULT_ASSET_OPTIONS, retries: 3, backoffMs: 20, timeoutMs: 5000 });
    assert.ok(res.ok, 'debe verificarse: ' + res.problems.join('; '));
    const html = fs.readFileSync(file, 'utf8');
    assert.ok(html.length > 2000, 'HTML con contenido');
    assert.match(html, /\.\.\/assets\//, 'assets reescritos a locales');
    const marked = await page.$$eval('iframe[data-ccna-content]', (els) => els.map((e) => e.getAttribute('title')));
    assert.deepStrictEqual(marked, ['Course content'], 'se marca solo el iframe de contenido');
  } finally {
    await browser.close();
    await fx.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('capítulo bloqueado por el instructor ("Contenido Bloqueado"): falla rápido y sin reintentos', async () => {
  const puppeteer = require('puppeteer');
  const { waitForChapterContent, isChapterLocked, ChapterLockedError } = require('../lib/wait-for-chapter-content');
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
  try {
    const page = await browser.newPage();
    await page.setContent('<main id="main-content"><div class="launchContainer"><p>1.1. Características y funciones de OSPF</p><p>Algo de texto normal</p></div></main>');
    assert.strictEqual(await isChapterLocked(page), false);
    await page.setContent(
      '<main id="main-content"><div class="launchContainer"><div class="lockedCard"><h2>Contenido Bloqueado</h2>' +
        '<p>El contenido de esta página no es visible porque se encuentrea bloqueado. Su instructor puede desbloquear esta página cuando sea el momento de trabajar en ella.</p></div></div></main>'
    );
    assert.strictEqual(await isChapterLocked(page), true);
    const t0 = Date.now();
    await assert.rejects(
      waitForChapterContent(page, 'https://www.netacad.com/es/launch?id=x&tab=curriculum&view=y&_chapter=1.1'),
      (e) => e instanceof ChapterLockedError && /bloqueado por el instructor/.test(e.message)
    );
    assert.ok(Date.now() - t0 < 30000, 'no debe esperar los 90 s del contenido');
  } finally {
    await browser.close();
  }
});

test('el enlace #sub-X.Y.Z de un cuestionario (sin data-sub) lleva a su pantalla de inicio', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'save-chapter-html.ts'), 'utf8');
  assert.match(src, /querySelector\('\.assessment-start-screen, assessment-loader'\)/);
});
