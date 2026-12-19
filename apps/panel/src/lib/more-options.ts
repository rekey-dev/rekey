/** Lists the forms whose "More options" block this browser left open, so the server renders them open and the page does not jump. */
export const MORE_OPTIONS_COOKIE = 'rekey_more_options';

const FORM_KEY = /^[a-z][a-z0-9-]{0,47}$/;
const MAX_FORMS = 60;

export function readOpenForms(cookie: string | undefined): string[] {
  if (!cookie) return [];
  return cookie.split('.').filter((key) => FORM_KEY.test(key)).slice(0, MAX_FORMS);
}

export function writeOpenForms(forms: Iterable<string>): string {
  return [...new Set(forms)].filter((key) => FORM_KEY.test(key)).slice(-MAX_FORMS).join('.');
}
