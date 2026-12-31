/**
 * 義守書店 in the shop's own lettering, for the top of an email. Mail apps show
 * neither SVG nor web fonts, so it is a picture: .brand-name of site/index.html
 * drawn at three times its size, 354 x 96, on a clear ground. It travels inside
 * the email because many apps, Proton Mail among them, hold back pictures from
 * the web.
 *
 * There are two. DARK, pale letters, is for apps that follow the style sheet
 * below in dark mode. Others, such as Gmail's, may darken the email themselves
 * and leave its pictures alone, so the black letters of LIGHT have an edge in
 * the email's own #F9F9F9: unseen on it, and an outline on a dark ground.
 */
const LIGHT =
  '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';

const DARK =
  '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' +
  'tLJwUV/jAAAAAElFTkSuQmCC';

const img = (cid, css) => '<img class="' + cid + '" src="cid:' + cid + '" width="118" height="32" alt="義守書店"' +
  ' style="' + css + 'border:0;margin-left:-2px;font-size:20px;font-weight:700">';

export const NAME_IMG = img('name-light', 'display:block;') + img('name-dark', 'display:none;');

/* For the email's <style>: which of the two shows. */
export const NAME_DARK = '.name-light{display:none!important}.name-dark{display:block!important}';

const file = (contentId, png) => ({
  disposition: 'inline',
  contentId,
  filename: contentId + '.png',
  type: 'image/png',
  content: Uint8Array.from(atob(png), (c) => c.charCodeAt(0)),
});

export const NAME_FILES = [file('name-light', LIGHT), file('name-dark', DARK)];
