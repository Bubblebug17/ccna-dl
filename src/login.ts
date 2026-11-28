import { HTTPResponse, Page, Target } from 'puppeteer';
import { log } from './ui/log';
import { catchedRace, delay } from './util/promise';
import { waitUntil } from './util/retry';
import { waitForSpinners } from './wait-for-spinners';

const isContextGone = (e: unknown) =>
  /Execution context was destroyed|Cannot find context|detached Frame/i.test(String((e as Error)?.message ?? e));

export async function login(page: Page, user: string, password: string) {
  log.detail("Login Page Loaded");
  const userElm = await page.$('input[name="username"]');
  if (!userElm) throw 'Username input not found.';
  await userElm.type(user);

  const nextBtn = await page.$('input[name="login"]');
  if (!nextBtn) {
    throw 'No next button found.';
  }

  // navigation
  const waitForNav = () =>
    page.waitForNavigation({ waitUntil: 'networkidle2' });

  // cookie banner
  const waitForCookies = () =>
    page.waitForSelector(
      '.save-preference-btn-handler.onetrust-close-btn-handler',
      { visible: true, hidden: false }
    );

  // https://www.cisco.com/c/en/us/about/legal/privacy-full.html page
  const waitForPrivacyPage = () =>
    page
      .browser()
      .waitForTarget((target) =>
        target.url().includes('about/legal/privacy-full.html')
      );

  // handle multiple scenarios
  nextBtn.click().catch(() => undefined);
  let nextThing = await catchedRace([
    waitForNav(),
    waitForCookies(),
    waitForPrivacyPage(),
  ]);
  // privacy page
  if (nextThing instanceof Target) {
    const page = await nextThing.page();
    page && (await page.close());

    nextBtn.click().catch(() => undefined);
    nextThing = await catchedRace([waitForNav(), waitForCookies()]);
  }

  // cookie banner
  if (!(nextThing instanceof HTTPResponse)) {
    const savePrefsBtn = nextThing;
    if (savePrefsBtn) {
      await savePrefsBtn.click();
      await delay(1000);

      // se registra la espera ANTES del clic para no perder la navegación
      await Promise.all([waitForNav(), nextBtn.click()]);
    }
  }

  // en cuanto aparece el campo de contraseña seguimos (máx. 8 s; tolera la navegación de Keycloak)
  await waitUntil(async () => {
    try {
      return !!(await page.$('input[name="password"]'));
    } catch (e) {
      if (isContextGone(e)) return false;
      throw e;
    }
  }, 8000, 100);
  await waitForSpinners(page);

  const pwElm = await page.$('input[name="password"]');
  if (!pwElm) throw 'Password input not found.';
  await pwElm.type(password);

  const submitBtn = await page.$('input[name="login"]');
  if (!submitBtn) throw 'Login submit button not found.';
  log.detail("Credentials Submitted");
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2' }).catch((e) => {
      if (!isContextGone(e) && !/timeout/i.test(String(e?.message ?? e))) throw e;
    }),
    submitBtn.click(),
  ]);
  log.detail("Navigation Completed");
  // Tras el envío hay varios saltos (Keycloak → /dashboard → /es/dashboard). Se espera a un
  // resultado conocido tolerando "Execution context was destroyed" entre navegaciones.
  const INVALID = 'Invalid username or password.';
  const outcome = async (): Promise<'dashboard' | 'invalid' | null> => {
    try {
      const url = page.url();
      if (/\/dashboard\b/.test(url) && !/auth\.netacad/.test(url)) return 'dashboard';
      if ((await page.content()).includes(INVALID)) return 'invalid';
    } catch (e) {
      if (!isContextGone(e)) throw e;
    }
    return null;
  };
  let result: 'dashboard' | 'invalid' | null = null;
  await waitUntil(async () => (result = await outcome()) !== null, 20000, 200);
  if (result === 'invalid') throw INVALID;
  if (result !== 'dashboard') throw 'Login Failed';
  // La URL termina asentándose en /dashboard o /<idioma>/dashboard: se espera a que deje de cambiar
  // y a que la cabecera muestre el perfil antes de leerlo.
  let last = '';
  let stableSince = Date.now();
  await waitUntil(
    async () => {
      const u = page.url();
      if (u !== last) {
        last = u;
        stableSince = Date.now();
        return false;
      }
      return Date.now() - stableSince >= 1000;
    },
    10000,
    200
  );
  await page.waitForSelector('.headerProfileName--cqryb', { timeout: 15000 }).catch(() => undefined);
  log.detail("Login Successful");
  //log.detail(await page.content());
}
