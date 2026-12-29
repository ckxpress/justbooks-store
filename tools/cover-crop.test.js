'use strict';
/* site/cover-crop.js on drawn photos: a book, tilted and seen at an angle, on
 * different tables. Run: npm run test:cover */
const Crop = require('../site/cover-crop.js');
const Ean13 = require('../site/ean13.js');

let failures = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (ok || detail === undefined ? '' : '\n       ' + JSON.stringify(detail)));
  if (!ok) failures++;
}

let seed = 7;
const random = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };

/** Whether [x, y] is in the quadrilateral, and where in it: [across, down] from 0 to 1. */
function within(q, x, y) {
  // Newton's method on the bilinear map: close enough to a true projection here.
  let u = 0.5;
  let v = 0.5;
  for (let i = 0; i < 8; i++) {
    const p = [0, 1].map((k) => (q[0][k] * (1 - u) + q[1][k] * u) * (1 - v) + (q[3][k] * (1 - u) + q[2][k] * u) * v);
    const du = [0, 1].map((k) => (q[1][k] - q[0][k]) * (1 - v) + (q[2][k] - q[3][k]) * v);
    const dv = [0, 1].map((k) => (q[3][k] - q[0][k]) * (1 - u) + (q[2][k] - q[1][k]) * u);
    const det = du[0] * dv[1] - dv[0] * du[1];
    const ex = x - p[0];
    const ey = y - p[1];
    u += (ex * dv[1] - dv[0] * ey) / det;
    v += (du[0] * ey - ex * du[1]) / det;
  }
  return u >= 0 && u <= 1 && v >= 0 && v <= 1 ? [u, v] : null;
}

function photo(w, h, q, table, cover, noise = 8) {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const at = q && within(q, x + 0.5, y + 0.5);
      const rgb = at ? cover(at[0], at[1]) : table(x, y);
      const n = (random() - 0.5) * noise;
      for (let c = 0; c < 3; c++) px[(y * w + x) * 4 + c] = rgb[c] + n;
      px[(y * w + x) * 4 + 3] = 255;
    }
  }
  return px;
}

const W = 450;
const H = 600;
const plain = (...rgb) => () => rgb;
// A band, a framed picture and lines of a title: all have straight edges too.
const design = (paper, ink) => (u, v) => (
  (u > 0.15 && u < 0.85 && v > 0.35 && v < 0.75) || v > 0.88 || (v > 0.1 && v < 0.2 && u > 0.2 && u < 0.8 && Math.floor(u * 24) % 2) ? ink : paper);
const wood = (x, y) => { const g = 12 * Math.sin(y / 5 + Math.sin(x / 60) * 2); return [150 + g, 105 + g, 65 + g]; };

const views = {
  straight: [[90, 80], [360, 80], [360, 500], [90, 500]],
  tilted: [[120, 70], [385, 115], [325, 520], [60, 475]],
  'from below': [[130, 120], [330, 125], [390, 520], [65, 510]],
  'a landscape book': [[40, 180], [410, 200], [400, 460], [45, 445]],
};
const books = {
  'white on wood': [wood, design([240, 238, 230], [40, 60, 120])],
  'dark on a white table': [plain(225, 224, 220), design([30, 32, 40], [200, 170, 60])],
  'red on green of the same grey': [plain(60, 125, 60), design([190, 62, 60], [230, 220, 200])],
};
for (const [view, q] of Object.entries(views)) {
  for (const [name, [table, cover]] of Object.entries(books)) {
    const got = Crop.find(photo(W, H, q, table, cover), W, H);
    const off = got && Math.max(...got.map((p, i) => Math.hypot(p[0] - q[i][0], p[1] - q[i][1])));
    check(view + ', ' + name, got && off < 6, { got, off });
  }
}
check('an empty table has no cover', Crop.find(photo(W, H, null, wood), W, H) === null);
check('nor has a dark photo', Crop.find(photo(W, H, null, plain(12, 12, 14)), W, H) === null);
const big = photo(900, 1200, views.tilted.map((p) => p.map((n) => n * 2)), wood, books['white on wood'][1]);
const found = Crop.find(big, 900, 1200);
check('corners are in the photo\'s own pixels', found && Math.hypot(found[2][0] - 650, found[2][1] - 1040) < 20, found);

/* Straightening, with a true projection: a chequered square. */
const q = [[20, 10], [180, 30], [170, 190], [30, 160]];
const src = photo(200, 200, null, (x, y) => [x, y, 0], null, 0);
const out = Crop.straighten(src, 200, 200, q, { width: 100, height: 100, data: new Uint8ClampedArray(40000) });
const at = (x, y) => [...out.data.slice((y * 100 + x) * 4, (y * 100 + x) * 4 + 2)];
const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 3;
check('each corner goes to its corner', near(at(0, 0), q[0]) && near(at(99, 0), q[1]) && near(at(99, 99), q[2]) && near(at(0, 99), q[3]), [at(0, 0), at(99, 0), at(99, 99), at(0, 99)]);
// Straight lines stay straight, so the diagonals still cross in the middle.
const cross = (() => {
  const [a, b, c, d] = q;
  const den = (a[0] - c[0]) * (b[1] - d[1]) - (a[1] - c[1]) * (b[0] - d[0]);
  const m = a[0] * c[1] - a[1] * c[0];
  const n = b[0] * d[1] - b[1] * d[0];
  return [(m * (b[0] - d[0]) - (a[0] - c[0]) * n) / den, (m * (b[1] - d[1]) - (a[1] - c[1]) * n) / den];
})();
check('and the middle to the middle', near(at(50, 50), cross), [at(50, 50), cross]);
check('corners dragged across each other are not a cover', Crop.sound(q) && !Crop.sound([q[1], q[0], q[2], q[3]]) && !Crop.sound([[150, 150], q[1], q[2], q[3]]));

const inner = Crop.trimmed([[0, 0], [200, 0], [200, 100], [0, 100]], 0.01);
check('trimming takes a little off every side', JSON.stringify(inner.map((p) => p.map(Math.round))) === '[[2,1],[198,1],[198,99],[2,99]]', inner);
check('a cover fills the photo, a picture on it does not', Crop.fills(views.straight, W, H) && !Crop.fills([[150, 200], [300, 200], [300, 400], [150, 400]], W, H));

/* Mending the light: a cover of ink and paper, and of one flat colour. */
const look = (of) => Crop.enhance(photo(60, 80, null, of, null, 0), 60, 80);
const pixel = (px, x, y) => [...px.slice((y * 60 + x) * 4, (y * 60 + x) * 4 + 3)];
const inked = (paper, ink) => (x, y) => (x > 20 && x < 40 && y > 20 && y < 60 ? ink : paper);
const dim = look(inked([180, 172, 150], [45, 43, 38]));
const paper = pixel(dim, 5, 5);
check('dim paper is light again', Math.min(...paper) > 190, paper);
check('with less of the lamp\'s yellow', (paper[0] - paper[2]) / paper[0] < 0.7 * (180 - 150) / 180, paper);
check('and ink is dark', Math.max(...pixel(dim, 30, 40)) < 35, pixel(dim, 30, 40));
const good = look(inked([250, 250, 250], [5, 5, 5]));
check('a good photo hardly changes', pixel(good, 5, 5).every((v) => v > 244) && pixel(good, 30, 40).every((v) => v < 8), [pixel(good, 5, 5), pixel(good, 30, 40)]);
const red = pixel(look(plain(150, 30, 35)), 30, 40);
check('a red cover stays red', red[0] > 3 * red[1] && red[0] > 3 * red[2] && red[0] < 240, red);
const night = pixel(look(plain(20, 22, 40)), 30, 40);
check('and a dark one dark', Math.max(...night) < 45, night);

const named = (name) => Crop.isbnInName(name, Ean13.isbnFrom);
check('the ISBN in a file name', ['9789620701238.jpg', '978-962-07-0123-8_cover (2).png', 'Cover 978 962 07 0123 8.JPG', '商務_9789620701238_封面.jpeg'].every((n) => named(n) === '9789620701238'),
  ['9789620701238.jpg', '978-962-07-0123-8_cover (2).png', 'Cover 978 962 07 0123 8.JPG', '商務_9789620701238_封面.jpeg'].map(named));
check('the old ten digits too', named('9620701232.jpg') === '9789620701238', named('9620701232.jpg'));
check('and none in others', ['IMG_20261228_153012.jpg', '9789620701239.jpg', '封面.jpg', ''].every((n) => named(n) === ''));

console.log(failures ? '\n' + failures + ' failed' : '\nall passed');
process.exit(failures ? 1 : 0);
