/**
 * 義守書店 in the shop's own lettering, for the top of an email. Mail apps show
 * neither SVG nor web fonts, so it is a picture: .brand-name of site/index.html
 * drawn at three times its size, 348 x 96. It travels inside the email because
 * many apps, Proton Mail among them, hold back pictures from the web. Its
 * ground is the email's own #F9F9F9, not clear: an app that darkens an email
 * would otherwise leave black words on black.
 */
const PNG =
  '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';

export const NAME_IMG = '<img src="cid:name" width="116" height="32" alt="義守書店" style="display:block;border:0;font-size:20px;font-weight:700">';

export const NAME_FILE = {
  disposition: 'inline',
  contentId: 'name',
  filename: 'justbooks.png',
  type: 'image/png',
  content: Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0)),
};
