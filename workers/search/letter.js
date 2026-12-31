/**
 * What the emails about one thing share: the sender, and the look of the page.
 * The daily email (daily-mail.js) is a list, and has its own.
 */
import { NAME_DARK, NAME_FILES, NAME_IMG } from './mail-name.js';

export const SITE = 'https://justbooks.store/';
export const FROM = { email: 'staff@justbooks.store', name: '義守書店店員' };

/** `body` is HTML, under the shop's name. Class `soft` is for the small print. */
export function letter(body) {
  return {
    html: '<!doctype html><html lang="zh-HK"><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">' +
      '<meta name="supported-color-schemes" content="light dark"><style>:root{color-scheme:light dark}' +
      '@media (prefers-color-scheme:dark){.page{background:#131313!important;color:#F9F9F9!important}.soft{color:#BDBDBD!important}' + NAME_DARK + '}' +
      '</style></head><body class="page" style="margin:0;padding:32px 20px;background:#F9F9F9;color:#131313;' +
      'font-family:-apple-system,BlinkMacSystemFont,\'PingFang HK\',\'Noto Sans HK\',\'Microsoft JhengHei\',sans-serif;font-size:16px;line-height:1.7">' +
      '<div style="max-width:440px;margin:0 auto">' +
      '<div style="margin:0 0 20px">' + NAME_IMG + '</div>' + body + '</div></body></html>',
    attachments: NAME_FILES,
  };
}
