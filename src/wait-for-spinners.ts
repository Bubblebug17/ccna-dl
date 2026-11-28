import { ElementHandle, Page, TimeoutError } from 'puppeteer';

// waits until there is no .loading-spinner / .init-loader-wheel (cargador de la SPA de Netacad) left or max 10s
// (works only if there is at least one child element)
export async function waitForSpinners(elm: ElementHandle | Page) {
  try {
    await elm.waitForSelector(':scope:not(:has(.loading-spinner, .init-loader-wheel)) > *', {
      timeout: 10000,
    });
  } catch (e) {
    if (!(e instanceof TimeoutError)) {
      throw e;
    }
  }
}
