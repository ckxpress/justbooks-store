/**
 * Finding the front of a book in a photo, and making it straight.
 *
 * Works on plain pixel arrays, as getImageData() gives them, so that Node can
 * test it (npm run test:cover). Drawing, and asking whether the corners are
 * right, is market.js's.
 *
 * A quadrilateral here is its four corners, [x, y] each, clockwise from the
 * one that becomes the top left.
 */
(function (root) {
  'use strict';

  /* The long side of the picture corners are looked for in. A cover's edges
     are its longest straight lines at any size, and its small print is not. */
  var LOOK = 240;
  var STEP = 2; // degrees between the directions tried
  var TURNS = 180 / STEP;
  var LEAN = 32; // degrees an edge may be off level or upright
  var LINES = 9; // kept in each direction

  /**
   * How sharply each pixel differs from its neighbours, and which way. Of the
   * three colours, the one that differs most: a red book on a green cloth has
   * no edge in grey.
   */
  function edges(px, w, h) {
    var force = new Float32Array(w * h);
    var angle = new Float32Array(w * h);
    var soft = new Float32Array(w * h * 3);
    for (var c = 0; c < 3; c++) {
      for (var y = 0; y < h; y++) {
        for (var x = 0; x < w; x++) {
          var sum = 0;
          for (var dy = -1; dy <= 1; dy++) {
            for (var dx = -1; dx <= 1; dx++) {
              var yy = Math.min(h - 1, Math.max(0, y + dy));
              var xx = Math.min(w - 1, Math.max(0, x + dx));
              sum += px[(yy * w + xx) * 4 + c];
            }
          }
          soft[(y * w + x) * 3 + c] = sum / 9;
        }
      }
    }
    for (var j = 1; j < h - 1; j++) {
      for (var i = 1; i < w - 1; i++) {
        var best = 0;
        for (var k = 0; k < 3; k++) {
          var at = (j * w + i) * 3 + k;
          var up = at - w * 3;
          var down = at + w * 3;
          var gx = soft[up + 3] + 2 * soft[at + 3] + soft[down + 3] - soft[up - 3] - 2 * soft[at - 3] - soft[down - 3];
          var gy = soft[down - 3] + 2 * soft[down] + soft[down + 3] - soft[up - 3] - 2 * soft[up] - soft[up + 3];
          var g = Math.sqrt(gx * gx + gy * gy);
          if (g > best) {
            best = g;
            force[j * w + i] = g;
            angle[j * w + i] = Math.atan2(gy, gx);
          }
        }
      }
    }
    return { force: force, angle: angle };
  }

  /** The strongest straight lines, as { t, r }: x cos t + y sin t = r. */
  function lines(edge, w, h, weak) {
    var most = Math.ceil(Math.sqrt(w * w + h * h));
    var wide = 2 * most + 1;
    var votes = new Float32Array(TURNS * wide);
    var cos = [];
    var sin = [];
    for (var t = 0; t < TURNS; t++) {
      cos.push(Math.cos(t * STEP * Math.PI / 180));
      sin.push(Math.sin(t * STEP * Math.PI / 180));
    }
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var f = edge.force[y * w + x];
        if (f < weak) continue;
        // An edge runs across the way its pixels differ, so each pixel only
        // votes for the few lines it could be on.
        var own = Math.round(edge.angle[y * w + x] * 180 / Math.PI / STEP);
        var vote = Math.min(f, weak * 4);
        for (var d = -3; d <= 3; d++) {
          var turn = (own + d + 2 * TURNS) % TURNS;
          votes[turn * wide + Math.round(x * cos[turn] + y * sin[turn]) + most] += vote;
        }
      }
    }
    function strongest(ok) {
      var found = [];
      while (found.length < LINES) {
        var best = 0;
        var where = -1;
        for (var a = 0; a < TURNS; a++) {
          if (!ok(a * STEP)) continue;
          for (var b = a * wide; b < (a + 1) * wide; b++) if (votes[b] > best) { best = votes[b]; where = b; }
        }
        if (where === -1) break;
        var ta = Math.floor(where / wide);
        var r = where % wide - most;
        found.push({ t: ta * STEP * Math.PI / 180, r: r });
        // Its near copies, which are the same edge a pixel or a degree off.
        for (var da = -4; da <= 4; da++) {
          var tt = (ta + da + TURNS) % TURNS;
          var side = ta + da < 0 || ta + da >= TURNS ? -r : r;
          for (var dr = -5; dr <= 5; dr++) {
            var cell = side + dr + most;
            if (cell >= 0 && cell < wide) votes[tt * wide + cell] = 0;
          }
        }
      }
      return found;
    }
    return {
      upright: strongest(function (deg) { return deg <= LEAN || deg >= 180 - LEAN; }),
      level: strongest(function (deg) { return Math.abs(deg - 90) <= LEAN; }),
    };
  }

  function meet(a, b) {
    var det = Math.cos(a.t) * Math.sin(b.t) - Math.sin(a.t) * Math.cos(b.t);
    if (Math.abs(det) < 0.2) return null;
    return [(a.r * Math.sin(b.t) - b.r * Math.sin(a.t)) / det, (b.r * Math.cos(a.t) - a.r * Math.cos(b.t)) / det];
  }

  function distance(a, b) { return Math.sqrt((a[0] - b[0]) * (a[0] - b[0]) + (a[1] - b[1]) * (a[1] - b[1])); }

  /** Of a side, the part that has an edge along it in the picture. */
  function backed(edge, w, h, weak, a, b) {
    var long = distance(a, b);
    var steps = Math.max(8, Math.round(long / 2));
    var nx = (b[1] - a[1]) / long;
    var ny = (a[0] - b[0]) / long;
    var on = 0;
    for (var s = 0; s <= steps; s++) {
      var x = a[0] + (b[0] - a[0]) * s / steps;
      var y = a[1] + (b[1] - a[1]) * s / steps;
      for (var d = -2; d <= 2; d++) {
        var xi = Math.round(x + nx * d);
        var yi = Math.round(y + ny * d);
        if (xi < 0 || yi < 0 || xi >= w || yi >= h) continue;
        var at = yi * w + xi;
        if (edge.force[at] < weak) continue;
        if (Math.abs(Math.cos(edge.angle[at]) * nx + Math.sin(edge.angle[at]) * ny) > 0.88) { on++; break; }
      }
    }
    return on / (steps + 1);
  }

  /**
   * The line that the edge pixels along a side are really on. The lines voted
   * for are whole degrees and pixels, which over the length of a cover can
   * leave a corner visibly off.
   */
  function settle(edge, w, h, weak, a, b) {
    var long = distance(a, b);
    var tx = (b[0] - a[0]) / long;
    var ty = (b[1] - a[1]) / long;
    var dots = [];
    // Not the ends, where the next side's edge is as near.
    for (var s = long * 0.06; s <= long * 0.94; s += 1) {
      var most = 0;
      var off = 0;
      for (var d = -5; d <= 5; d++) {
        var xi = Math.round(a[0] + tx * s + ty * d);
        var yi = Math.round(a[1] + ty * s - tx * d);
        if (xi < 0 || yi < 0 || xi >= w || yi >= h) continue;
        var at = yi * w + xi;
        var f = edge.force[at] * Math.abs(Math.cos(edge.angle[at]) * ty - Math.sin(edge.angle[at]) * tx);
        // Nearer ones first: a title close to the edge has edges too.
        f *= 1 - Math.abs(d) * 0.08;
        if (f > weak * 0.8 && f > most) { most = f; off = (xi - a[0]) * ty - (yi - a[1]) * tx; }
      }
      if (most) dots.push([s, off]);
    }
    var slope = 0;
    var start = 0;
    for (var round = 0; round < 3 && dots.length > 7; round++) {
      var n = dots.length;
      var ms = 0;
      var mo = 0;
      dots.forEach(function (p) { ms += p[0] / n; mo += p[1] / n; });
      var up = 0;
      var down = 0;
      dots.forEach(function (p) { up += (p[0] - ms) * (p[1] - mo); down += (p[0] - ms) * (p[0] - ms); });
      slope = up / down;
      start = mo - slope * ms;
      dots = dots.filter(function (p) { return Math.abs(p[1] - start - slope * p[0]) < 3 - round; });
    }
    var from = [a[0] + ty * start, a[1] - tx * start];
    var to = [from[0] + long * tx + ty * slope * long, from[1] + long * ty - tx * slope * long];
    var t = Math.atan2(to[0] - from[0], from[1] - to[1]);
    return { t: t, r: from[0] * Math.cos(t) + from[1] * Math.sin(t) };
  }

  function area(q) {
    var sum = 0;
    for (var i = 0; i < 4; i++) sum += q[i][0] * q[(i + 1) % 4][1] - q[(i + 1) % 4][0] * q[i][1];
    return sum / 2;
  }

  /** `px` at most LOOK a side, which is all the detail that is of use. */
  function shrink(px, w, h) {
    var scale = Math.min(1, LOOK / Math.max(w, h));
    if (scale === 1) return { px: px, w: w, h: h, scale: 1 };
    var sw = Math.max(1, Math.round(w * scale));
    var sh = Math.max(1, Math.round(h * scale));
    var out = new Uint8ClampedArray(sw * sh * 4);
    for (var y = 0; y < sh; y++) {
      var y0 = Math.floor(y * h / sh);
      var y1 = Math.max(y0 + 1, Math.floor((y + 1) * h / sh));
      for (var x = 0; x < sw; x++) {
        var x0 = Math.floor(x * w / sw);
        var x1 = Math.max(x0 + 1, Math.floor((x + 1) * w / sw));
        for (var c = 0; c < 3; c++) {
          var sum = 0;
          for (var yy = y0; yy < y1; yy++) for (var xx = x0; xx < x1; xx++) sum += px[(yy * w + xx) * 4 + c];
          out[(y * sw + x) * 4 + c] = sum / ((y1 - y0) * (x1 - x0));
        }
        out[(y * sw + x) * 4 + 3] = 255;
      }
    }
    return { px: out, w: sw, h: sh, scale: sw / w };
  }

  /**
   * The cover's four corners, or null if nothing in the photo is clearly one.
   * It is the largest shape with an edge along all four sides that has the
   * proportions of a book.
   */
  function find(px, width, height) {
    var small = shrink(px, width, height);
    var w = small.w;
    var h = small.h;
    var edge = edges(small.px, w, h);
    // What counts as an edge depends on the light: a share of the strongest.
    var sorted = Array.prototype.slice.call(edge.force).sort(function (a, b) { return a - b; });
    var weak = Math.max(24, sorted[Math.floor(sorted.length * 0.98)] * 0.22);
    var found = lines(edge, w, h, weak);
    var best = null;
    var top = 0;
    found.upright.forEach(function (u1, i) {
      found.upright.slice(i + 1).forEach(function (u2) {
        found.level.forEach(function (l1, j) {
          found.level.slice(j + 1).forEach(function (l2) {
            var q = [meet(u1, l1), meet(u2, l1), meet(u2, l2), meet(u1, l2)];
            if (!q.every(function (p) { return p && p[0] > -w * 0.04 && p[1] > -h * 0.04 && p[0] < w * 1.04 && p[1] < h * 1.04; })) return;
            if (q[0][0] > q[1][0]) q = [q[1], q[0], q[3], q[2]];
            if (q[0][1] > q[3][1]) q = [q[3], q[2], q[1], q[0]];
            var part = area(q) / (w * h);
            if (part < 0.12) return;
            var size = sizeOf(q);
            var shape = size.width / size.height;
            if (shape < 0.45 || shape > 2.1) return;
            // Opposite sides of a book seen from the front are much alike.
            if (Math.min(distance(q[0], q[1]) / distance(q[3], q[2]), distance(q[3], q[2]) / distance(q[0], q[1])) < 0.6) return;
            if (Math.min(distance(q[0], q[3]) / distance(q[1], q[2]), distance(q[1], q[2]) / distance(q[0], q[3])) < 0.6) return;
            var sides = q.map(function (p, k) { return backed(edge, w, h, weak, p, q[(k + 1) % 4]); });
            var least = Math.min.apply(null, sides);
            if (least < 0.5) return;
            var score = (sides[0] + sides[1] + sides[2] + sides[3]) / 4 + least * 0.5 + Math.sqrt(part) * 0.6;
            if (score > top) { top = score; best = q; }
          });
        });
      });
    });
    if (!best) return null;
    var sides = best.map(function (p, k) { return settle(edge, w, h, weak, p, best[(k + 1) % 4]); });
    var closer = sides.map(function (side, k) { return meet(sides[(k + 3) % 4], side); });
    if (closer.every(function (p, k) { return p && distance(p, best[k]) < 10; })) best = closer;
    return best.map(function (p) {
      return [Math.min(width, Math.max(0, (p[0] + 0.5) / small.scale)), Math.min(height, Math.max(0, (p[1] + 0.5) / small.scale))];
    });
  }

  /** How large the cover is, once straight, in the photo's own pixels. */
  function sizeOf(q) {
    return {
      width: (distance(q[0], q[1]) + distance(q[3], q[2])) / 2,
      height: (distance(q[0], q[3]) + distance(q[1], q[2])) / 2,
    };
  }

  /** Whether the four corners, as moved by hand, still go round the same way
   * with room between them. */
  function sound(q) {
    return area(q) > 0 && q.every(function (p, i) {
      var a = q[(i + 3) % 4];
      var b = q[(i + 1) % 4];
      return (p[0] - a[0]) * (b[1] - p[1]) - (p[1] - a[1]) * (b[0] - p[0]) > 0 && distance(p, b) > 1;
    });
  }

  /** The projection that takes the unit square to `q`: x = (ax + by + c) / (gx + hy + 1). */
  function projection(q) {
    var dx1 = q[1][0] - q[2][0];
    var dx2 = q[3][0] - q[2][0];
    var dx3 = q[0][0] - q[1][0] + q[2][0] - q[3][0];
    var dy1 = q[1][1] - q[2][1];
    var dy2 = q[3][1] - q[2][1];
    var dy3 = q[0][1] - q[1][1] + q[2][1] - q[3][1];
    var det = dx1 * dy2 - dx2 * dy1;
    var g = (dx3 * dy2 - dx2 * dy3) / det;
    var h = (dx1 * dy3 - dx3 * dy1) / det;
    return {
      a: q[1][0] - q[0][0] + g * q[1][0], b: q[3][0] - q[0][0] + h * q[3][0], c: q[0][0],
      d: q[1][1] - q[0][1] + g * q[1][1], e: q[3][1] - q[0][1] + h * q[3][1], f: q[0][1],
      g: g, h: h,
    };
  }

  /** What is inside `q`, straight, as `out.width` by `out.height` pixels
   * written to `out.data`. Best at no less than half the photo's own size. */
  function straighten(px, w, h, q, out) {
    var m = projection(q);
    for (var y = 0; y < out.height; y++) {
      var v = (y + 0.5) / out.height;
      for (var x = 0; x < out.width; x++) {
        var u = (x + 0.5) / out.width;
        var z = m.g * u + m.h * v + 1;
        var sx = Math.min(w - 1.001, Math.max(0, (m.a * u + m.b * v + m.c) / z - 0.5));
        var sy = Math.min(h - 1.001, Math.max(0, (m.d * u + m.e * v + m.f) / z - 0.5));
        var x0 = Math.floor(sx);
        var y0 = Math.floor(sy);
        var fx = sx - x0;
        var fy = sy - y0;
        var at = (y0 * w + x0) * 4;
        var to = (y * out.width + x) * 4;
        for (var c = 0; c < 3; c++) {
          out.data[to + c] = (px[at + c] * (1 - fx) + px[at + 4 + c] * fx) * (1 - fy) +
            (px[at + w * 4 + c] * (1 - fx) + px[at + w * 4 + 4 + c] * fx) * fy;
        }
        out.data[to + 3] = 255;
      }
    }
    return out;
  }

  /** `q` drawn in by `part` of its size on every side: a book's edge is
   * rounded and worn, and a line of the table shows along it otherwise. */
  function trimmed(q, part) {
    function at(u, v) {
      return [0, 1].map(function (k) {
        return (q[0][k] * (1 - u) + q[1][k] * u) * (1 - v) + (q[3][k] * (1 - u) + q[2][k] * u) * v;
      });
    }
    return [at(part, part), at(1 - part, part), at(1 - part, 1 - part), at(part, 1 - part)];
  }

  /** The value that `part` of the `n` counted in `counts` are at or under. */
  function rank(counts, n, part) {
    var sum = 0;
    for (var v = 0; v < 255; v++) {
      sum += counts[v];
      if (sum >= n * part) return v;
    }
    return 255;
  }

  /**
   * Makes a photo of a cover look more like the cover, in place: dark parts
   * dark and light parts light again, the colour of the lamp taken off, and a
   * little sharper. Each has a limit, since a cover may well be meant to be
   * dim, pale or all one colour.
   */
  function enhance(px, w, h) {
    var n = w * h;
    var light = new Float32Array(n);
    var counts = new Uint32Array(256);
    var i;
    var c;
    for (i = 0; i < n; i++) {
      light[i] = px[i * 4] * 0.299 + px[i * 4 + 1] * 0.587 + px[i * 4 + 2] * 0.114;
      counts[Math.round(light[i])]++;
    }
    var low = rank(counts, n, 0.005);
    var high = rank(counts, n, 0.99);

    // What is lightest is most often paper. If it is nearly white, how far it
    // is from white is the lamp, or cream paper: so not all of it goes.
    var paper = [0, 0, 0];
    var many = 0;
    for (i = 0; i < n; i++) {
      if (Math.round(light[i]) < high) continue;
      for (c = 0; c < 3; c++) paper[c] += px[i * 4 + c];
      many++;
    }
    paper = paper.map(function (sum) { return sum / many; });
    var most = Math.max.apply(null, paper);
    var tint = high > 110 && Math.min.apply(null, paper) > most * 0.6;
    var black = Math.min(low, 40) * 0.6;
    var lamp = paper.map(function (v) { return tint ? 1 + ((most - black) / (v - black) - 1) * 0.7 : 1; });
    var gain = Math.max(1, Math.min(1.5, 248 / Math.max(1, high - black)));
    for (i = 0; i < n; i++) {
      // The difference from the pixels around it, more of which is sharper.
      // Small ones are left: they are the camera's grain.
      var x = i % w;
      var y = (i - x) / w;
      var edge = 0;
      if (x && y && x < w - 1 && y < h - 1) {
        edge = light[i] - (light[i - 1] + light[i + 1] + light[i - w] + light[i + w]) / 4;
        edge = Math.abs(edge) < 3 ? 0 : Math.max(-24, Math.min(24, edge * 0.6));
      }
      for (c = 0; c < 3; c++) px[i * 4 + c] = Math.max(0, Math.min(255, ((px[i * 4 + c] - black) * lamp[c] + edge) * gain));
    }
    return px;
  }

  /** Whether `q` is enough of the photo, 30% or `least`, to be the book it was
   * taken of, and not a picture on its cover: asked where nobody checks the corners. */
  function fills(q, w, h, least) { return area(q) >= w * h * (least || 0.3); }

  /** The ISBN in a file's name, as 13 digits, or ''. "978-988-..._cover (2).jpg" */
  function isbnInName(name, isbnFrom) {
    var runs = String(name).replace(/\.[a-z0-9]+$/i, '').match(/[0-9][0-9Xx\-\s]{8,}/g) || [];
    for (var i = 0; i < runs.length; i++) {
      var digits = runs[i].replace(/[^0-9Xx]/g, '').toUpperCase();
      var tries = [/97[89]\d{10}/.exec(digits), /^\d{9}[\dX]/.exec(digits)];
      for (var j = 0; j < tries.length; j++) {
        var isbn = tries[j] && isbnFrom(tries[j][0]);
        if (isbn) return isbn;
      }
    }
    return '';
  }

  var api = { find: find, sizeOf: sizeOf, sound: sound, straighten: straighten, trimmed: trimmed, enhance: enhance, fills: fills, isbnInName: isbnInName };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.CoverCrop = api;
})(typeof window !== 'undefined' ? window : null);
