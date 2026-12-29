import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PNG } from 'pngjs';
import {
  assertSourcesExist,
  clamp,
  createAtomicPackWriter,
  createEmpty,
  extractLayerAlpha,
  hasNativeAlpha,
  loadRequiredPng,
  smoothstep,
} from '../rigkit/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const REQUIRED_SHEETS = [
  'master_front.png',
  'sheet_back_hair.png',
  'sheet_body_inner.png',
  'sheet_arms.png',
  'sheet_coat_tails.png',
  'sheet_face_clean.png',
  'sheet_ears_earrings.png',
  'sheet_front_hair.png',
  'expr_happy_open.png',
  'expr_pout_starry.png',
];

const SRC_DIR = process.env.HYPERION_SRC_DIR || path.join(REPO_ROOT, 'assets-src', 'hyperion');
const TARGET_DIR = path.join(REPO_ROOT, 'public', 'characters', 'hyperion');
const SANITY_OUT = process.env.HYPERION_SANITY_OUT || null;

const W = 864;
const H = 1152;
const MID_X = 430.9;
const HD_SCALE = 4;

function clonePng(src) {
  const out = new PNG({ width: src.width, height: src.height });
  src.data.copy(out.data);
  return out;
}

function colorDist(a, b, idx) {
  return (
    Math.abs(a.data[idx] - b.data[idx]) +
    Math.abs(a.data[idx + 1] - b.data[idx + 1]) +
    Math.abs(a.data[idx + 2] - b.data[idx + 2])
  );
}

function cubicWeight(t) {
  const a = -0.5;
  const x = Math.abs(t);
  if (x <= 1) return (a + 2) * x * x * x - (a + 3) * x * x + 1;
  if (x < 2) return a * x * x * x - 5 * a * x * x + 8 * a * x - 4 * a;
  return 0;
}

function sampleBicubic(png, fx, fy) {
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const dx = fx - x0, dy = fy - y0;
  let r = 0, g = 0, b = 0, a = 0;
  for (let m = -1; m <= 2; m++) {
    const yy = clamp(y0 + m, 0, png.height - 1);
    const wy = cubicWeight(dy - m);
    for (let n = -1; n <= 2; n++) {
      const xx = clamp(x0 + n, 0, png.width - 1);
      const wx = cubicWeight(dx - n);
      const w = wx * wy;
      const i = (yy * png.width + xx) * 4;
      const pa = png.data[i + 3] / 255;
      r += png.data[i] * pa * w;
      g += png.data[i + 1] * pa * w;
      b += png.data[i + 2] * pa * w;
      a += pa * w;
    }
  }
  const ac = clamp(a, 0, 1);
  if (ac <= 0.002) return [0, 0, 0, 0];
  return [
    clamp(Math.round(r / ac), 0, 255),
    clamp(Math.round(g / ac), 0, 255),
    clamp(Math.round(b / ac), 0, 255),
    clamp(Math.round(ac * 255), 0, 255),
  ];
}

function upscaleRegionHD(png, bounds, scale = HD_SCALE, sharpenAlpha = false) {
  const hw = bounds.w * scale, hh = bounds.h * scale;
  const out = createEmpty(hw, hh);
  for (let y = 0; y < hh; y++) {
    const fy = bounds.y + (y + 0.5) / scale - 0.5;
    for (let x = 0; x < hw; x++) {
      const fx = bounds.x + (x + 0.5) / scale - 0.5;
      let [r, g, b, a] = sampleBicubic(png, fx, fy);
      if (sharpenAlpha && a > 0 && a < 255) {
        a = clamp(Math.round(smoothstep(0.18, 0.82, a / 255) * 255), 0, 255);
      }
      const i = (y * hw + x) * 4;
      out.data[i] = r; out.data[i + 1] = g; out.data[i + 2] = b; out.data[i + 3] = a;
    }
  }
  return out;
}

function copyMask(src, fn) {
  const out = createEmpty(W, H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const a = src.data[i + 3];
      if (a === 0) continue;
      const res = fn(x, y, src.data[i], src.data[i + 1], src.data[i + 2], a, i);
      if (!res) continue;
      out.data[i] = src.data[i]; out.data[i + 1] = src.data[i + 1]; out.data[i + 2] = src.data[i + 2];
      out.data[i + 3] = typeof res === 'number' ? clamp(Math.round(res), 0, 255) : a;
    }
  }
  return out;
}

function removeSmallComponents(png, minPixels = 80, alphaThr = 16) {
  const visited = new Uint8Array(W * H);
  const out = clonePng(png);
  const q = new Int32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const start = y * W + x;
      if (visited[start] || out.data[start * 4 + 3] <= alphaThr) continue;
      let head = 0, tail = 0;
      q[tail++] = start;
      visited[start] = 1;
      while (head < tail) {
        const p = q[head++];
        const px = p % W, py = (p - px) / W;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = py + dy;
          if (ny < 0 || ny >= H) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = px + dx;
            if (nx < 0 || nx >= W) continue;
            const np = ny * W + nx;
            if (!visited[np] && out.data[np * 4 + 3] > alphaThr) {
              visited[np] = 1;
              q[tail++] = np;
            }
          }
        }
      }
      if (tail < minPixels) {
        for (let k = 0; k < tail; k++) {
          const i = q[k] * 4;
          out.data[i] = 0; out.data[i + 1] = 0; out.data[i + 2] = 0; out.data[i + 3] = 0;
        }
      }
    }
  }
  return out;
}

function measureSkinRGB(master) {
  let mr = 0, mg = 0, mb = 0, mn = 0;
  for (let y = 132; y <= 144; y++) {
    for (let x = 404; x <= 418; x++) {
      const i = (y * W + x) * 4;
      mr += master.data[i]; mg += master.data[i + 1]; mb += master.data[i + 2]; mn++;
    }
  }
  return [mr / mn, mg / mn, mb / mn];
}

function cleanFaceBase(faceRaw, skinRGB) {
  // sheet_face_clean is already 0.0px-drift pixel-locked (386..475, 50..172)!
  // Smoothly remove any residual center nose dot so independent nose has zero ghosting,
  // and gently match tone to master cheek skin.
  const out = clonePng(faceRaw);
  const [sr, sg, sb] = skinRGB;
  for (let y = 123; y <= 142; y++) {
    for (let x = 424; x <= 438; x++) {
      const i = (y * W + x) * 4;
      if (out.data[i + 3] < 200) continue;
      // Interpolate smoothly from clean skin at x=421 and x=441
      const li = (y * W + 421) * 4;
      const ri = (y * W + 441) * 4;
      const t = (x - 421) / 20;
      const br = out.data[li] * (1 - t) + out.data[ri] * t;
      const bg = out.data[li + 1] * (1 - t) + out.data[ri + 1] * t;
      const bb = out.data[li + 2] * (1 - t) + out.data[ri + 2] * t;
      const d = Math.hypot((x - 431) / 6.5, (y - 132.5) / 8.5);
      const blend = 1 - smoothstep(0.45, 1.0, d);
      if (blend > 0) {
        out.data[i] = clamp(Math.round(out.data[i] * (1 - blend) + br * blend), 0, 255);
        out.data[i + 1] = clamp(Math.round(out.data[i + 1] * (1 - blend) + bg * blend), 0, 255);
        out.data[i + 2] = clamp(Math.round(out.data[i + 2] * (1 - blend) + bb * blend), 0, 255);
      }
    }
  }
  return out;
}

function cleanBodyInner(bodyRaw, skinRGB) {
  const out = clonePng(bodyRaw);
  // 1. Color-match extended bare neck (y=154..182) to master skin tone + fade top cap cleanly
  let nr = 0, ng = 0, nb = 0, nn = 0;
  for (let y = 160; y <= 178; y++) {
    for (let x = 423; x <= 439; x++) {
      const i = (y * W + x) * 4;
      if (bodyRaw.data[i + 3] > 200) {
        nr += bodyRaw.data[i]; ng += bodyRaw.data[i + 1]; nb += bodyRaw.data[i + 2]; nn++;
      }
    }
  }
  if (nn > 0) {
    nr /= nn; ng /= nn; nb /= nn;
    const tr = skinRGB[0] * 0.94, tg = skinRGB[1] * 0.91, tb = skinRGB[2] * 0.90;
    const dr = tr - nr, dg = tg - ng, db = tb - nb;
    for (let y = 152; y <= 183; y++) {
      for (let x = 410; x <= 452; x++) {
        const i = (y * W + x) * 4;
        if (out.data[i + 3] < 10) continue;
        const r = out.data[i], g = out.data[i + 1], b = out.data[i + 2];
        if (r > 130 && r > b + 15) {
          const fade = 1 - smoothstep(179, 183, y);
          out.data[i] = clamp(Math.round(r + dr * fade), 0, 255);
          out.data[i + 1] = clamp(Math.round(g + dg * fade), 0, 255);
          out.data[i + 2] = clamp(Math.round(b + db * fade), 0, 255);
        }
        if (y <= 162) {
          out.data[i + 3] = Math.round(out.data[i + 3] * smoothstep(154, 162, y));
        }
      }
    }
  }
  // 2. Erase the partial bare upper-arm skin stubs extending outside Hyperion's sleeveless turtleneck (y=198..340)
  for (let y = 198; y <= 345; y++) {
    for (let x = 318; x <= 544; x++) {
      const i = (y * W + x) * 4;
      if (out.data[i + 3] === 0) continue;
      if (x < 372 || x > 490) {
        // Erase warm skin + arm outline outside the black sleeveless bodice
        const r = out.data[i], g = out.data[i + 1], b = out.data[i + 2];
        const isBareArm = (r > 135 && r > b + 12) || x < 362 || x > 500;
        if (isBareArm) {
          out.data[i] = 0; out.data[i + 1] = 0; out.data[i + 2] = 0; out.data[i + 3] = 0;
        }
      }
    }
  }
  return removeSmallComponents(out, 200, 12);
}

function buildNeckShadow(bodyPng) {
  const out = createEmpty(W, H);
  const cx = MID_X, topY = 171, botY = 182;
  for (let y = topY; y <= botY; y++) {
    for (let x = 412; x <= 450; x++) {
      const i = (y * W + x) * 4;
      if (bodyPng.data[i + 3] < 30 || bodyPng.data[i] < 110) continue;
      const dx = (x - cx) / 16;
      const dy = (y - topY) / (botY - topY);
      const vCurve = dy - 0.25 * (1 - dx * dx);
      if (Math.abs(dx) > 1.05 || vCurve > 0.9) continue;
      const edgeX = 1 - smoothstep(0.65, 1.05, Math.abs(dx));
      const edgeY = (1 - smoothstep(0.45, 0.9, vCurve)) * smoothstep(-0.2, 0.2, dy);
      const a = clamp(Math.round(edgeX * edgeY * 140), 0, 255);
      if (a <= 2) continue;
      out.data[i] = 152; out.data[i + 1] = 104; out.data[i + 2] = 100; out.data[i + 3] = a;
    }
  }
  return out;
}

function extractUpperJacket(master, bodyPng, armsPng) {
  // 1:1 native-resolution isolation of Hyperion's tailored dark charcoal-brown upper coat,
  // luminous cream-gold lapels, gold piping, and black-and-gold waist belt!
  const jacket = createEmpty(W, H);
  for (let y = 184; y <= 394; y++) {
    for (let x = 315; x <= 548; x++) {
      const i = (y * W + x) * 4;
      const ma = master.data[i + 3];
      if (ma < 10) continue;
      const r = master.data[i], g = master.data[i + 1], b = master.data[i + 2];
      const ba = bodyPng.data[i + 3];
      const aa = armsPng.data[i + 3];
      const dBody = ba > 160 ? colorDist(master, bodyPng, i) : 999;
      const dArm = aa > 160 ? colorDist(master, armsPng, i) : 999;

      const isCreamLapel = r > 170 && g > 155 && b > 130;
      const isGoldTrim = r > 165 && g > 125 && b < 115 && r - b > 60;
      const inBeltBand = y >= 352 && y <= 392 && x >= 370 && x <= 492;
      const inUpperBodice = y >= 186 && y <= 392 && x >= 332 && x <= 530;

      // Exclude center open V-neck showing matte black turtleneck (above y=342, inside lapels)
      if (ba > 180 && dBody < 44 && !inBeltBand && !isCreamLapel && !isGoldTrim && y < 350 && x >= 398 && x <= 464) continue;
      // Exclude independent flared sleeves outside shoulder seam
      if (aa > 180 && dArm < 38 && y > 248 && !inBeltBand && (x < 368 || x > 494)) continue;
      if (aa > 180 && dArm < 35 && (x < 344 || x > 518)) continue;

      if (inBeltBand || inUpperBodice) {
        jacket.data[i] = r; jacket.data[i + 1] = g; jacket.data[i + 2] = b; jacket.data[i + 3] = ma;
      }
    }
  }
  return removeSmallComponents(jacket, 140, 12);
}

function splitCoatTails(coatTailsPng, bodyPng) {
  // Continuous champagne-beige interior lining in skirt_coat_back (zIndex 1, behind wide trousers)
  // Crisp dark charcoal-brown & gold-piped outer lapels strictly outside trousers in skirt_pleated (zIndex 6)
  const coatBack = createEmpty(W, H);
  const coatFront = createEmpty(W, H);
  for (let y = 380; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const a = coatTailsPng.data[i + 3];
      if (a < 6) continue;
      const r = coatTailsPng.data[i], g = coatTailsPng.data[i + 1], b = coatTailsPng.data[i + 2];

      coatBack.data[i] = r; coatBack.data[i + 1] = g; coatBack.data[i + 2] = b; coatBack.data[i + 3] = a;

      // Distinguish warm champagne-beige / brown shaded lining vs dark charcoal outer coat + gold piping
      const isGoldPiping = r > 175 && g > 130 && b < 115 && r - b > 65;
      const isChampagneLining = !isGoldPiping && r > b + 20 && r > 76 && g > 54;
      const overlapBody = bodyPng.data[i + 3] > 50;
      // Keep the entire crisp dark-charcoal outer coat flaps + diagonal gold pocket piping intact (exclude interior champagne lining!)
      const allowFrontFlap = !isChampagneLining && (y < 480 || isGoldPiping || !overlapBody);
      if (allowFrontFlap) {
        coatFront.data[i] = r; coatFront.data[i + 1] = g; coatFront.data[i + 2] = b; coatFront.data[i + 3] = a;
      }
    }
  }
  return {
    coatBack: removeSmallComponents(coatBack, 120, 12),
    coatFront: removeSmallComponents(coatFront, 120, 12),
  };
}

function splitFrontHair(frontHairPng, earsRaw) {
  const sideR = createEmpty(W, H);
  const sideL = createEmpty(W, H);
  const bangs = createEmpty(W, H);

  for (let y = 32; y <= 182; y++) {
    for (let x = 340; x <= 512; x++) {
      const i = (y * W + x) * 4;
      const a = frontHairPng.data[i + 3];
      if (a < 6) continue;
      const r = frontHairPng.data[i], g = frontHairPng.data[i + 1], b = frontHairPng.data[i + 2];

      // Carve clean window where Hyperion's circular gold earpiece & bar drop earrings sit
      if (y >= 118 && earsRaw.data[i + 3] > 24) continue;

      // Framing ash-blonde bob side locks tucked smoothly behind bangs from y=90
      if (x < 394 && y >= 90) {
        const t = smoothstep(90, 114, y);
        const sa = Math.round(a * t);
        const ba = Math.round(a * (1 - smoothstep(108, 126, y)));
        if (sa > 4) { sideR.data[i] = r; sideR.data[i + 1] = g; sideR.data[i + 2] = b; sideR.data[i + 3] = sa; }
        if (ba > 4) { bangs.data[i] = r; bangs.data[i + 1] = g; bangs.data[i + 2] = b; bangs.data[i + 3] = ba; }
        continue;
      }
      if (x > 468 && y >= 90) {
        const t = smoothstep(90, 114, y);
        const sa = Math.round(a * t);
        const ba = Math.round(a * (1 - smoothstep(108, 126, y)));
        if (sa > 4) { sideL.data[i] = r; sideL.data[i + 1] = g; sideL.data[i + 2] = b; sideL.data[i + 3] = sa; }
        if (ba > 4) { bangs.data[i] = r; bangs.data[i + 1] = g; bangs.data[i + 2] = b; bangs.data[i + 3] = ba; }
        continue;
      }

      bangs.data[i] = r; bangs.data[i + 1] = g; bangs.data[i + 2] = b; bangs.data[i + 3] = a;
    }
  }
  return {
    sideR: removeSmallComponents(sideR, 40, 12),
    sideL: removeSmallComponents(sideL, 40, 12),
    bangs: removeSmallComponents(bangs, 80, 12),
  };
}

function extractNose(master, skinRGB) {
  const nose = createEmpty(W, H);
  const [sr, sg, sb] = skinRGB;
  for (let y = 123; y <= 141; y++) {
    for (let x = 424; x <= 438; x++) {
      const i = (y * W + x) * 4;
      const r = master.data[i], g = master.data[i + 1], b = master.data[i + 2];
      const diff = Math.abs(r - sr) + Math.abs(g - sg) + Math.abs(b - sb);
      if (diff > 18 && r > b) {
        nose.data[i] = r; nose.data[i + 1] = g; nose.data[i + 2] = b;
        nose.data[i + 3] = clamp(Math.round((diff - 14) * 4.5), 0, 230);
      }
    }
  }
  return nose;
}

function extractEyebrow(master, frontHairPng, x0, x1, y0, y1, skinRGB) {
  const brow = createEmpty(W, H);
  const [sr, sg, sb] = skinRGB;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = (y * W + x) * 4;
      if (frontHairPng.data[i + 3] > 140) continue;
      const r = master.data[i], g = master.data[i + 1], b = master.data[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const diff = (sr - r) + (sg - g) + (sb - b);
      if (lum < 175 && diff > 42) {
        brow.data[i] = r; brow.data[i + 1] = g; brow.data[i + 2] = b;
        brow.data[i + 3] = clamp(Math.round((diff - 32) * 2.4), 0, 255);
      }
    }
  }
  return brow;
}

function extractEyeSuite(master, exprHappy, exprPout, frontHairPng, skinRGB, side) {
  const isL = side === 'L';
  const cx = isL ? 454.3 : 407.5;
  const cy = isL ? 115.3 : 115.6;
  const xMin = isL ? 440 : 393;
  const xMax = isL ? 470 : 423;
  const yMin = 105;
  const yMax = 124;

  const sclera = createEmpty(W, H);
  const iris = createEmpty(W, H);
  const irisGlow = createEmpty(W, H);
  const hlMain = createEmpty(W, H);
  const hlSub = createEmpty(W, H);
  const starry = createEmpty(W, H);
  const lashesUpper = createEmpty(W, H);
  const lashesLower = createEmpty(W, H);
  const crease = createEmpty(W, H);
  const closed = createEmpty(W, H);

  const [sr, sg, sb] = skinRGB;
  const colTop = new Int32Array(W).fill(9999);
  const colBot = new Int32Array(W).fill(-1);

  for (let y = yMin; y <= yMax; y++) {
    for (let x = xMin; x <= xMax; x++) {
      const i = (y * W + x) * 4;
      if (frontHairPng.data[i + 3] > 150) continue;
      const r = master.data[i], g = master.data[i + 1], b = master.data[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const skinDiff = Math.abs(r - sr) + Math.abs(g - sg) + Math.abs(b - sb);
      if (skinDiff < 20 && r > g + 8 && r > b + 15) continue;

      const isWhiteSclera = lum > 186 && Math.abs(r - b) < 34 && b > 168 && y >= cy - 4.0 && y <= cy + 3.6 && Math.abs(x - cx) <= 11.5;
      const isAmberIris = r > 120 && r - b > 55 && Math.abs(x - cx) <= 7.5 && y >= cy - 4.5 && y <= cy + 4.0;
      const isCrease = y <= cy - 6.5 && lum > 70 && lum < 200;
      const isLowerLash = !isAmberIris && !isWhiteSclera && y >= cy + 2.5 && y <= cy + 6.2 && Math.abs(x - cx) <= 11 && lum < 195 && skinDiff > 22;
      const isUpperLash = !isAmberIris && !isWhiteSclera && y < cy + 2.5 && lum < 150 && skinDiff > 34;

      if (isWhiteSclera || isAmberIris) {
        if (y < colTop[x]) colTop[x] = y;
        if (y > colBot[x]) colBot[x] = y;
      }

      if (isCrease) {
        crease.data[i] = r; crease.data[i + 1] = g; crease.data[i + 2] = b;
        crease.data[i + 3] = clamp(Math.round(skinDiff * 2.2), 0, 210);
      } else if (isLowerLash) {
        lashesLower.data[i] = r; lashesLower.data[i + 1] = g; lashesLower.data[i + 2] = b;
        lashesLower.data[i + 3] = clamp(Math.round(skinDiff * 2.4), 0, 235);
      } else if (isUpperLash) {
        lashesUpper.data[i] = r; lashesUpper.data[i + 1] = g; lashesUpper.data[i + 2] = b;
        lashesUpper.data[i + 3] = clamp(Math.round(skinDiff * 3.0), 0, 255);
      }
    }
  }

  for (let x = xMin; x <= xMax; x++) {
    if (colBot[x] < colTop[x]) continue;
    const tY = Math.max(yMin, colTop[x]);
    const bY = Math.min(yMax, colBot[x]);
    const span = Math.max(1, bY - tY);
    for (let y = tY; y <= bY; y++) {
      const t = (y - tY) / span;
      const shadow = Math.max(0, 1 - t / 0.45);
      const i = (y * W + x) * 4;
      sclera.data[i] = Math.round(254 - shadow * 25);
      sclera.data[i + 1] = Math.round(252 - shadow * 26);
      sclera.data[i + 2] = Math.round(250 - shadow * 24);
      sclera.data[i + 3] = y === tY ? 215 : y === bY ? 225 : 255;
    }
  }

  const rx = 6.0, ry = 4.9;
  for (let y = Math.floor(cy - ry - 2); y <= Math.ceil(cy + ry + 2); y++) {
    for (let x = Math.floor(cx - rx - 2); x <= Math.ceil(cx + rx + 2); x++) {
      const dx = (x - cx) / rx, dy = (y - cy) / ry;
      const d = Math.hypot(dx, dy);
      if (d > 1.08) continue;
      const i = (y * W + x) * 4;
      const edgeA = 1 - smoothstep(0.84, 1.08, d);
      iris.data[i] = 212; iris.data[i + 1] = 148; iris.data[i + 2] = 48;
      iris.data[i + 3] = clamp(Math.round(edgeA * 255), 0, 255);
      if (dy > 0.12 && d < 0.88) {
        const gMask = smoothstep(0.12, 0.55, dy) * (1 - smoothstep(0.55, 0.88, d));
        const ga = clamp(Math.round(gMask * 215), 0, 255);
        if (ga > 4) {
          irisGlow.data[i] = 255; irisGlow.data[i + 1] = 226; irisGlow.data[i + 2] = 115; irisGlow.data[i + 3] = ga;
        }
      }
    }
  }

  const drawSpot = (png, hx, hy, rSpot, col, maxA = 255) => {
    for (let y = Math.floor(hy - rSpot - 1); y <= Math.ceil(hy + rSpot + 1); y++) {
      for (let x = Math.floor(hx - rSpot - 1); x <= Math.ceil(hx + rSpot + 1); x++) {
        const d = Math.hypot(x - hx, y - hy) / rSpot;
        if (d > 1.15) continue;
        const i = (y * W + x) * 4;
        const a = clamp(Math.round((1 - smoothstep(0.45, 1.15, d)) * maxA), 0, 255);
        if (a > png.data[i + 3]) {
          png.data[i] = col[0]; png.data[i + 1] = col[1]; png.data[i + 2] = col[2]; png.data[i + 3] = a;
        }
      }
    }
  };
  drawSpot(hlMain, cx - 2.4, cy - 1.7, 1.95, [255, 255, 255], 255);
  drawSpot(hlSub, cx + 2.5, cy + 1.9, 1.25, [255, 248, 215], 235);

  for (let y = Math.floor(cy - 6); y <= Math.ceil(cy + 6); y++) {
    for (let x = Math.floor(cx - 6); x <= Math.ceil(cx + 6); x++) {
      const dx = Math.abs(x - cx), dy = Math.abs(y - cy);
      const starDist = Math.min(Math.hypot(dx * 0.45, dy * 1.65), Math.hypot(dx * 1.65, dy * 0.45));
      const core = Math.hypot(dx, dy);
      const val = Math.max(1 - smoothstep(0.6, 2.8, starDist), (1 - smoothstep(0.5, 2.2, core)) * 0.9);
      const a = clamp(Math.round(val * 255), 0, 255);
      if (a > 6) {
        const i = (y * W + x) * 4;
        starry.data[i] = 255; starry.data[i + 1] = 242; starry.data[i + 2] = 175; starry.data[i + 3] = a;
      }
    }
  }

  for (let y = yMin; y <= yMax; y++) {
    for (let x = xMin; x <= xMax; x++) {
      const i = (y * W + x) * 4;
      if (frontHairPng.data[i + 3] > 180) continue;
      const r = exprHappy.data[i], g = exprHappy.data[i + 1], b = exprHappy.data[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const diff = (sr - r) + (sg - g) + (sb - b);
      if (lum < 155 && diff > 55) {
        closed.data[i] = r; closed.data[i + 1] = g; closed.data[i + 2] = b;
        closed.data[i + 3] = clamp(Math.round((diff - 42) * 2.5), 0, 255);
      }
    }
  }

  return {
    cx, cy, rx, ry,
    sclera, iris, irisGlow, hlMain, hlSub, starry,
    lashesUpper, lashesLower, crease, closed,
  };
}

function renderChampagneGoldIrisHD(eye, bounds, scale = HD_SCALE) {
  const hw = bounds.w * scale, hh = bounds.h * scale;
  const out = createEmpty(hw, hh);
  for (let y = 0; y < hh; y++) {
    const fy = bounds.y + (y + 0.5) / scale - 0.5;
    const dy = (fy - eye.cy) / eye.ry;
    for (let x = 0; x < hw; x++) {
      const fx = bounds.x + (x + 0.5) / scale - 0.5;
      const dx = (fx - eye.cx) / eye.rx;
      const d = Math.hypot(dx, dy);
      if (d > 1.04) continue;
      const edgeA = 1 - smoothstep(0.92, 1.04, d);
      const pupil = 1 - smoothstep(0.24, 0.42, d);
      const rim = smoothstep(0.72, 0.96, d);
      const upperShade = clamp((0.18 - dy) * 0.95, 0, 1);
      const ang = Math.atan2(dy, dx);
      const fiber = Math.sin(ang * 14) * 0.055 * (1 - pupil) * (1 - rim);
      // Warm champagne-gold / honey-amber anime iris gradient
      let r = 174 + (1 - upperShade) * 76 - rim * 84 + fiber * 50;
      let g = 114 + (1 - upperShade) * 98 - rim * 66 + fiber * 45;
      let b = 34 + (1 - upperShade) * 52 - rim * 22 + fiber * 25;
      r = r * (1 - pupil * 0.85) + 42 * (pupil * 0.85);
      g = g * (1 - pupil * 0.85) + 26 * (pupil * 0.85);
      b = b * (1 - pupil * 0.85) + 18 * (pupil * 0.85);
      const i = (y * hw + x) * 4;
      out.data[i] = clamp(Math.round(r), 0, 255);
      out.data[i + 1] = clamp(Math.round(g), 0, 255);
      out.data[i + 2] = clamp(Math.round(b), 0, 255);
      out.data[i + 3] = clamp(Math.round(edgeA * 255), 0, 255);
    }
  }
  return out;
}

function renderGoldGlowHD(eye, bounds, scale = HD_SCALE) {
  const hw = bounds.w * scale, hh = bounds.h * scale;
  const out = createEmpty(hw, hh);
  for (let y = 0; y < hh; y++) {
    const fy = bounds.y + (y + 0.5) / scale - 0.5;
    const dy = (fy - eye.cy) / eye.ry;
    for (let x = 0; x < hw; x++) {
      const fx = bounds.x + (x + 0.5) / scale - 0.5;
      const dx = (fx - eye.cx) / eye.rx;
      const d = Math.hypot(dx, dy);
      if (dy <= 0.08 || d >= 0.90) continue;
      const mask = smoothstep(0.08, 0.52, dy) * (1 - smoothstep(0.54, 0.90, d));
      const a = clamp(Math.round(mask * 220), 0, 255);
      if (a <= 2) continue;
      const i = (y * hw + x) * 4;
      out.data[i] = 255; out.data[i + 1] = 228; out.data[i + 2] = 120; out.data[i + 3] = a;
    }
  }
  return out;
}

function renderSpotHD(hx, hy, rSpot, col, maxA, bounds, scale = HD_SCALE) {
  const hw = bounds.w * scale, hh = bounds.h * scale;
  const out = createEmpty(hw, hh);
  for (let y = 0; y < hh; y++) {
    const fy = bounds.y + (y + 0.5) / scale - 0.5;
    for (let x = 0; x < hw; x++) {
      const fx = bounds.x + (x + 0.5) / scale - 0.5;
      const d = Math.hypot(fx - hx, fy - hy) / rSpot;
      if (d > 1.08) continue;
      const a = clamp(Math.round((1 - smoothstep(0.55, 1.08, d)) * maxA), 0, 255);
      if (a <= 2) continue;
      const i = (y * hw + x) * 4;
      out.data[i] = col[0]; out.data[i + 1] = col[1]; out.data[i + 2] = col[2]; out.data[i + 3] = a;
    }
  }
  return out;
}

function renderGoldStarryHD(eye, bounds, scale = HD_SCALE) {
  const hw = bounds.w * scale, hh = bounds.h * scale;
  const out = createEmpty(hw, hh);
  for (let y = 0; y < hh; y++) {
    const fy = bounds.y + (y + 0.5) / scale - 0.5;
    const dy = Math.abs(fy - eye.cy);
    for (let x = 0; x < hw; x++) {
      const fx = bounds.x + (x + 0.5) / scale - 0.5;
      const dx = Math.abs(fx - eye.cx);
      const star = Math.min(Math.hypot(dx * 0.42, dy * 1.85), Math.hypot(dx * 1.85, dy * 0.42));
      const core = Math.hypot(dx, dy);
      const v = Math.max(1 - smoothstep(0.45, 2.5, star), (1 - smoothstep(0.4, 2.0, core)) * 0.95);
      const a = clamp(Math.round(v * 255), 0, 255);
      if (a <= 2) continue;
      const i = (y * hw + x) * 4;
      out.data[i] = 255;
      out.data[i + 1] = clamp(Math.round(234 + v * 21), 0, 255);
      out.data[i + 2] = clamp(Math.round(160 + v * 92), 0, 255);
      out.data[i + 3] = a;
    }
  }
  return out;
}

function extractMouthSuite(master, exprHappy, exprPout, skinRGB) {
  const [sr, sg, sb] = skinRGB;
  const closed = createEmpty(W, H);
  const cavity = createEmpty(W, H);
  const teeth = createEmpty(W, H);
  const tongue = createEmpty(W, H);
  const lipOpen = createEmpty(W, H);
  const pout = createEmpty(W, H);

  for (let y = 144; y <= 160; y++) {
    for (let x = 416; x <= 446; x++) {
      const i = (y * W + x) * 4;
      const r = master.data[i], g = master.data[i + 1], b = master.data[i + 2];
      const diff = (sr - r) + (sg - g) + (sb - b);
      if (diff > 26) {
        closed.data[i] = r; closed.data[i + 1] = g; closed.data[i + 2] = b;
        closed.data[i + 3] = clamp(Math.round((diff - 20) * 3.4), 0, 255);
      }
    }
  }

  let openMinX = W, openMaxX = 0, openMinY = H, openMaxY = 0;
  const openMask = new Uint8Array(W * H);
  for (let y = 142; y <= 162; y++) {
    for (let x = 415; x <= 447; x++) {
      const i = (y * W + x) * 4;
      const r = exprHappy.data[i], g = exprHappy.data[i + 1], b = exprHappy.data[i + 2];
      const dMaster = colorDist(exprHappy, master, i);
      const diffSkin = Math.abs(r - sr) + Math.abs(g - sg) + Math.abs(b - sb);
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const isTeeth = lum > 205 && Math.abs(r - b) < 28 && y <= 152;
      if (dMaster > 28 && (diffSkin > 34 || isTeeth)) {
        openMask[y * W + x] = 1;
        if (x < openMinX) openMinX = x;
        if (x > openMaxX) openMaxX = x;
        if (y < openMinY) openMinY = y;
        if (y > openMaxY) openMaxY = y;
      }
    }
  }
  const openMidY = (openMinY + openMaxY) * 0.5;
  for (let y = openMinY; y <= openMaxY; y++) {
    for (let x = openMinX; x <= openMaxX; x++) {
      if (!openMask[y * W + x]) continue;
      const i = (y * W + x) * 4;
      const r = exprHappy.data[i], g = exprHappy.data[i + 1], b = exprHappy.data[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;

      cavity.data[i] = 128; cavity.data[i + 1] = 52; cavity.data[i + 2] = 66; cavity.data[i + 3] = 255;

      if (lum > 195 && y <= openMinY + 5) {
        teeth.data[i] = Math.max(242, r); teeth.data[i + 1] = Math.max(240, g); teeth.data[i + 2] = Math.max(244, b); teeth.data[i + 3] = 255;
      } else if (lum < 120) {
        lipOpen.data[i] = r; lipOpen.data[i + 1] = g; lipOpen.data[i + 2] = b; lipOpen.data[i + 3] = 255;
      } else if (y >= openMidY - 1 && r > g + 22) {
        tongue.data[i] = r; tongue.data[i + 1] = g; tongue.data[i + 2] = b; tongue.data[i + 3] = 255;
      }
    }
  }

  for (let y = 144; y <= 162; y++) {
    for (let x = 418; x <= 444; x++) {
      const i = (y * W + x) * 4;
      const r = exprPout.data[i], g = exprPout.data[i + 1], b = exprPout.data[i + 2];
      const dMaster = colorDist(exprPout, master, i);
      const diffSkin = (sr - r) + (sg - g) + (sb - b);
      if (dMaster > 26 && diffSkin > 28) {
        pout.data[i] = r; pout.data[i + 1] = g; pout.data[i + 2] = b;
        pout.data[i + 3] = clamp(Math.round((diffSkin - 18) * 3.5), 0, 255);
      }
    }
  }

  return {
    closed: removeSmallComponents(closed, 10, 16),
    cavity: removeSmallComponents(cavity, 25, 16),
    teeth: removeSmallComponents(teeth, 10, 16),
    tongue: removeSmallComponents(tongue, 15, 16),
    lipOpen: removeSmallComponents(lipOpen, 12, 16),
    pout: removeSmallComponents(pout, 15, 16),
    mouthY: +(openMidY || 152).toFixed(1),
  };
}

function buildAvatar(master) {
  const size = 256;
  const out = createEmpty(size, size);
  const srcX0 = 315, srcY0 = 32, srcSpan = 232;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const fx = srcX0 + (x / size) * srcSpan;
      const fy = srcY0 + (y / size) * srcSpan;
      const [r, g, b, a] = sampleBicubic(master, fx, fy);
      const i = (y * size + x) * 4;
      out.data[i] = r; out.data[i + 1] = g; out.data[i + 2] = b; out.data[i + 3] = a;
    }
  }
  return out;
}

// --- Execute deterministic pipeline ---
assertSourcesExist(SRC_DIR, REQUIRED_SHEETS);

const loadNative = (file) => {
  const raw = loadRequiredPng(SRC_DIR, file, W, H);
  if (!hasNativeAlpha(raw)) throw new Error(`${file} must have native RGBA alpha`);
  return extractLayerAlpha(raw, { mode: 'native', label: file });
};

const master = loadNative('master_front.png');
const backHair = loadNative('sheet_back_hair.png');
const bodyRaw = loadNative('sheet_body_inner.png');
const armsRaw = loadNative('sheet_arms.png');
const coatTailsRaw = loadNative('sheet_coat_tails.png');
const faceRaw = loadNative('sheet_face_clean.png');
const earsRaw = loadNative('sheet_ears_earrings.png');
const frontHairRaw = loadNative('sheet_front_hair.png');
const exprHappy = loadNative('expr_happy_open.png');
const exprPout = loadNative('expr_pout_starry.png');

const skinRGB = measureSkinRGB(master);
const faceBase = cleanFaceBase(faceRaw, skinRGB);
const bodyInner = cleanBodyInner(bodyRaw, skinRGB);
const neckShadow = buildNeckShadow(bodyInner);
const armR = copyMask(armsRaw, (x) => x < MID_X);
const armL = copyMask(armsRaw, (x) => x >= MID_X);
const { coatBack, coatFront } = splitCoatTails(coatTailsRaw, bodyInner);
const jacket = extractUpperJacket(master, bodyInner, armsRaw);

// Ears + futuristic gold circular earpiece (right ear) + gold rectangular drop earrings
const earR = copyMask(earsRaw, (x, y) => x < MID_X && y <= 144);
const earL = copyMask(earsRaw, (x, y) => x >= MID_X && y <= 144);
const earringR = copyMask(earsRaw, (x, y) => x < MID_X && y >= 142);
const earringL = copyMask(earsRaw, (x, y) => x >= MID_X && y >= 142);

const nose = extractNose(master, skinRGB);
const eyeR = extractEyeSuite(master, exprHappy, exprPout, frontHairRaw, skinRGB, 'R');
const eyeL = extractEyeSuite(master, exprHappy, exprPout, frontHairRaw, skinRGB, 'L');
const browR = extractEyebrow(master, frontHairRaw, 390, 424, 96, 108, skinRGB);
const browL = extractEyebrow(master, frontHairRaw, 439, 472, 96, 108, skinRGB);
const mouth = extractMouthSuite(master, exprHappy, exprPout, skinRGB);
const { sideR, sideL, bangs } = splitFrontHair(frontHairRaw, earsRaw);

const partPngMap = new Map();
const reg = (writer, cfg) => {
  partPngMap.set(cfg.id, cfg.png);
  writer.registerPart(cfg);
};

const writer = createAtomicPackWriter(TARGET_DIR, 'hyperion', W, H);
try {
  // Back Hair & Champagne Coat Lining
  reg(writer, { id: 'back_hair', name: 'Back Hair (Ash-Blonde Bob)', nameZh: '香槟金短发后发', group: 'hair', png: backHair, pivotPx: [MID_X, 105], meshCols: 14, meshRows: 12 });
  reg(writer, { id: 'skirt_coat_back', name: 'Tailored Coat Champagne Lining', nameZh: '风衣香槟内衬摆', group: 'body', png: coatBack, pivotPx: [MID_X, 386], meshCols: 16, meshRows: 14 });

  // Arms (flared gold-banded sleeves)
  reg(writer, { id: 'arm_R', name: 'Right Flared Sleeve & Hand', nameZh: '右金边喇叭袖与手', group: 'body', png: armR, pivotPx: [364, 224], meshCols: 10, meshRows: 14 });
  reg(writer, { id: 'arm_L', name: 'Left Flared Sleeve & Hand', nameZh: '左金边喇叭袖与手', group: 'body', png: armL, pivotPx: [498, 224], meshCols: 10, meshRows: 14 });

  // Inner Body + Extended Neck & Neck Shadow
  reg(writer, { id: 'body_inner', name: 'Black Turtleneck, Wide Trousers & Boots', nameZh: '高领内搭、阔腿裤与延伸颈', group: 'body', png: bodyInner, pivotPx: [MID_X, 470], meshCols: 16, meshRows: 36 });
  reg(writer, { id: 'neck_shadow', name: 'Dynamic Chin Shadow', nameZh: '动态下颌颈影', group: 'body', png: neckShadow, pivotPx: [MID_X, 174], meshCols: 6, meshRows: 4, clipBy: 'body_inner' });

  // Lower Flaring Coat Outer Flaps & Upper Tailored Jacket (cream-gold lapels + waist belt)
  reg(writer, { id: 'skirt_pleated', name: 'Gold-Piped Tailored Coat Tails', nameZh: '金边深棕长风衣摆', group: 'body', png: coatFront, pivotPx: [MID_X, 386], meshCols: 16, meshRows: 14 });
  reg(writer, { id: 'jacket_torso', name: 'Tailored Coat Torso & Cream-Gold Lapels', nameZh: '香槟金翻领西装风衣', group: 'body', png: jacket, pivotPx: [MID_X, 248], meshCols: 14, meshRows: 12 });

  // Ears, Futuristic Gold Earpiece & Gold Bar Drop Earrings (behind face_base for natural yaw tuck)
  reg(writer, { id: 'ear_R', name: 'Right Ear & Gold Earpiece', nameZh: '右耳与金色通讯耳麦', group: 'head', png: earR, pivotPx: [389, 128], meshCols: 4, meshRows: 4 });
  reg(writer, { id: 'ear_L', name: 'Left Ear', nameZh: '左耳', group: 'head', png: earL, pivotPx: [472, 128], meshCols: 4, meshRows: 4 });
  reg(writer, { id: 'ear_R_earring', name: 'Right Gold Bar Earring', nameZh: '右金条耳坠', group: 'head', png: earringR, pivotPx: [391, 145], meshCols: 4, meshRows: 6 });
  reg(writer, { id: 'ear_L_earring', name: 'Left Gold Bar Earring', nameZh: '左金条耳坠', group: 'head', png: earringL, pivotPx: [470, 145], meshCols: 4, meshRows: 6 });

  // Clean Earless Face Base & Nose
  reg(writer, { id: 'face_base', name: 'Earless Face Base', nameZh: '无耳干净脸底', group: 'head', png: faceBase, pivotPx: [MID_X, 124], meshCols: 14, meshRows: 14 });
  reg(writer, { id: 'nose', name: 'Nose Tip', nameZh: '鼻尖立体影', group: 'face', png: nose, pivotPx: [MID_X, 132], meshCols: 2, meshRows: 2 });

  // Right Eye 10-Part Champagne-Gold Jelly Suite
  reg(writer, { id: 'eye_R_sclera', name: 'Right Sclera (Stencil)', nameZh: '右眼白（蒙版）', group: 'face', png: eyeR.sclera, pivotPx: [eyeR.cx, eyeR.cy], meshCols: 8, meshRows: 4 });
  reg(writer, { id: 'eye_R_iris', name: 'Right Golden-Amber Iris', nameZh: '右鎏金琥珀虹膜', group: 'face', png: eyeR.iris, pivotPx: [eyeR.cx, eyeR.cy], meshCols: 6, meshRows: 6, clipBy: 'eye_R_sclera' });
  reg(writer, { id: 'eye_R_iris_glow', name: 'Right Iris Gold Glow', nameZh: '右虹膜金辉', group: 'face', png: eyeR.irisGlow, pivotPx: [eyeR.cx, eyeR.cy + 2.5], meshCols: 4, meshRows: 4, clipBy: 'eye_R_sclera' });
  reg(writer, { id: 'eye_R_highlight_sub', name: 'Right Sub Highlight', nameZh: '右眼副高光', group: 'face', png: eyeR.hlSub, pivotPx: [eyeR.cx + 2.5, eyeR.cy + 2], meshCols: 4, meshRows: 4, clipBy: 'eye_R_sclera' });
  reg(writer, { id: 'eye_R_highlight_main', name: 'Right Main Highlight', nameZh: '右眼主高光', group: 'face', png: eyeR.hlMain, pivotPx: [eyeR.cx - 2.5, eyeR.cy - 2], meshCols: 4, meshRows: 4, clipBy: 'eye_R_sclera' });
  reg(writer, { id: 'eye_R_starry', name: 'Right Starry Overlay', nameZh: '右金星眼叠层', group: 'face', png: eyeR.starry, pivotPx: [eyeR.cx, eyeR.cy], meshCols: 4, meshRows: 4, clipBy: 'eye_R_sclera', includeInSanity: false });
  reg(writer, { id: 'eye_R_lashes_lower', name: 'Right Lower Lashes', nameZh: '右下睫毛', group: 'face', png: eyeR.lashesLower, pivotPx: [eyeR.cx, eyeR.cy + 5], meshCols: 6, meshRows: 2 });
  reg(writer, { id: 'eye_R_lashes_upper', name: 'Right Upper Lashes', nameZh: '右上睫毛', group: 'face', png: eyeR.lashesUpper, pivotPx: [eyeR.cx, eyeR.cy - 4.5], meshCols: 10, meshRows: 4 });
  reg(writer, { id: 'eye_R_crease', name: 'Right Eyelid Crease', nameZh: '右双眼皮褶', group: 'face', png: eyeR.crease, pivotPx: [eyeR.cx, eyeR.cy - 8.5], meshCols: 6, meshRows: 2 });
  reg(writer, { id: 'eye_R_closed', name: 'Right Closed Smile Eye', nameZh: '右微笑闭眼', group: 'face', png: eyeR.closed, pivotPx: [eyeR.cx, eyeR.cy], meshCols: 8, meshRows: 4, includeInSanity: false });

  // Left Eye 10-Part Champagne-Gold Jelly Suite
  reg(writer, { id: 'eye_L_sclera', name: 'Left Sclera (Stencil)', nameZh: '左眼白（蒙版）', group: 'face', png: eyeL.sclera, pivotPx: [eyeL.cx, eyeL.cy], meshCols: 8, meshRows: 4 });
  reg(writer, { id: 'eye_L_iris', name: 'Left Golden-Amber Iris', nameZh: '左鎏金琥珀虹膜', group: 'face', png: eyeL.iris, pivotPx: [eyeL.cx, eyeL.cy], meshCols: 6, meshRows: 6, clipBy: 'eye_L_sclera' });
  reg(writer, { id: 'eye_L_iris_glow', name: 'Left Iris Gold Glow', nameZh: '左虹膜金辉', group: 'face', png: eyeL.irisGlow, pivotPx: [eyeL.cx, eyeL.cy + 2.5], meshCols: 4, meshRows: 4, clipBy: 'eye_L_sclera' });
  reg(writer, { id: 'eye_L_highlight_sub', name: 'Left Sub Highlight', nameZh: '左眼副高光', group: 'face', png: eyeL.hlSub, pivotPx: [eyeL.cx + 2.5, eyeL.cy + 2], meshCols: 4, meshRows: 4, clipBy: 'eye_L_sclera' });
  reg(writer, { id: 'eye_L_highlight_main', name: 'Left Main Highlight', nameZh: '左眼主高光', group: 'face', png: eyeL.hlMain, pivotPx: [eyeL.cx - 2.5, eyeL.cy - 2], meshCols: 4, meshRows: 4, clipBy: 'eye_L_sclera' });
  reg(writer, { id: 'eye_L_starry', name: 'Left Starry Overlay', nameZh: '左金星眼叠层', group: 'face', png: eyeL.starry, pivotPx: [eyeL.cx, eyeL.cy], meshCols: 4, meshRows: 4, clipBy: 'eye_L_sclera', includeInSanity: false });
  reg(writer, { id: 'eye_L_lashes_lower', name: 'Left Lower Lashes', nameZh: '左下睫毛', group: 'face', png: eyeL.lashesLower, pivotPx: [eyeL.cx, eyeL.cy + 5], meshCols: 6, meshRows: 2 });
  reg(writer, { id: 'eye_L_lashes_upper', name: 'Left Upper Lashes', nameZh: '左上睫毛', group: 'face', png: eyeL.lashesUpper, pivotPx: [eyeL.cx, eyeL.cy - 4.5], meshCols: 10, meshRows: 4 });
  reg(writer, { id: 'eye_L_crease', name: 'Left Eyelid Crease', nameZh: '左双眼皮褶', group: 'face', png: eyeL.crease, pivotPx: [eyeL.cx, eyeL.cy - 8.5], meshCols: 6, meshRows: 2 });
  reg(writer, { id: 'eye_L_closed', name: 'Left Closed Smile Eye', nameZh: '左微笑闭眼', group: 'face', png: eyeL.closed, pivotPx: [eyeL.cx, eyeL.cy], meshCols: 8, meshRows: 4, includeInSanity: false });

  // Brows
  reg(writer, { id: 'brow_R', name: 'Right Eyebrow', nameZh: '右眉', group: 'face', png: browR, pivotPx: [407.5, 102], meshCols: 8, meshRows: 2 });
  reg(writer, { id: 'brow_L', name: 'Left Eyebrow', nameZh: '左眉', group: 'face', png: browL, pivotPx: [454.5, 102], meshCols: 8, meshRows: 2 });

  // 6-Layer AIUEO / VBridger Mouth
  reg(writer, { id: 'mouth_cavity', name: 'Mouth Cavity (Stencil)', nameZh: '口腔底色（蒙版）', group: 'face', png: mouth.cavity, pivotPx: [MID_X, mouth.mouthY], meshCols: 8, meshRows: 6, includeInSanity: false });
  reg(writer, { id: 'mouth_tongue', name: 'Tongue', nameZh: '粉红舌头', group: 'face', png: mouth.tongue, pivotPx: [MID_X, mouth.mouthY + 3], meshCols: 6, meshRows: 4, clipBy: 'mouth_cavity', includeInSanity: false });
  reg(writer, { id: 'mouth_teeth', name: 'Upper Teeth', nameZh: '洁白上牙', group: 'face', png: mouth.teeth, pivotPx: [MID_X, mouth.mouthY - 4], meshCols: 6, meshRows: 2, clipBy: 'mouth_cavity', includeInSanity: false });
  reg(writer, { id: 'mouth_lip_open', name: 'Open Lip Outline', nameZh: '张口唇线', group: 'face', png: mouth.lipOpen, pivotPx: [MID_X, mouth.mouthY], meshCols: 8, meshRows: 6, includeInSanity: false });
  reg(writer, { id: 'mouth_pout', name: 'Pout / O Mouth', nameZh: '嘟嘴 O 型口', group: 'face', png: mouth.pout, pivotPx: [MID_X, mouth.mouthY], meshCols: 6, meshRows: 4, includeInSanity: false });
  reg(writer, { id: 'mouth_closed', name: 'Closed Serene Smile', nameZh: '从容微笑闭口', group: 'face', png: mouth.closed, pivotPx: [MID_X, 152], meshCols: 6, meshRows: 2 });

  // Front Hair & Ash-Blonde Bob Side Locks
  reg(writer, { id: 'hair_side_R', name: 'Right Ash-Blonde Side Lock', nameZh: '右侧香槟金鬓发', group: 'hair', png: sideR, pivotPx: [382, 98], meshCols: 10, meshRows: 12 });
  reg(writer, { id: 'hair_side_L', name: 'Left Ash-Blonde Side Lock', nameZh: '左侧香槟金鬓发', group: 'hair', png: sideL, pivotPx: [480, 98], meshCols: 10, meshRows: 12 });
  reg(writer, { id: 'hair_bangs', name: 'Front Bangs & Crown Bob', nameZh: '中分刘海与冠发', group: 'hair', png: bangs, pivotPx: [MID_X, 58], meshCols: 14, meshRows: 12 });

  writer.writeAvatar(buildAvatar(master));

  const rig = writer.commit(
    {
      modelName: 'Hyperion · ITHAKA 03 NB3 Live2D',
      version: '1.0.0-nb3-rgba-hd',
      headPivot: [MID_X, 174.0],
      neckPivot: [MID_X, 198.0],
      eyeLCenter: [eyeL.cx, eyeL.cy],
      eyeRCenter: [eyeR.cx, eyeR.cy],
      mouthCenter: [MID_X, mouth.mouthY],
      bust: { left: [460, 276], right: [402, 276], radius: [36, 40], amount: 0.68 },
    },
    SANITY_OUT
  );

  // --- Post-pass: 4x HD supersampled head/face/eye/mouth/ear/front-hair textures ---
  const partsDir = path.join(TARGET_DIR, 'parts');
  const writeHD = (id, png) => fs.writeFileSync(path.join(partsDir, `${id}.png`), PNG.sync.write(png));
  const byId = new Map(rig.parts.map((p) => [p.id, p]));

  for (const [side, eye] of [['R', eyeR], ['L', eyeL]]) {
    writeHD(`eye_${side}_iris`, renderChampagneGoldIrisHD(eye, byId.get(`eye_${side}_iris`).bounds, HD_SCALE));
    writeHD(`eye_${side}_iris_glow`, renderGoldGlowHD(eye, byId.get(`eye_${side}_iris_glow`).bounds, HD_SCALE));
    writeHD(`eye_${side}_highlight_main`, renderSpotHD(eye.cx - 2.4, eye.cy - 1.7, 1.9, [255, 255, 255], 255, byId.get(`eye_${side}_highlight_main`).bounds, HD_SCALE));
    writeHD(`eye_${side}_highlight_sub`, renderSpotHD(eye.cx + 2.5, eye.cy + 1.9, 1.2, [255, 248, 215], 240, byId.get(`eye_${side}_highlight_sub`).bounds, HD_SCALE));
    writeHD(`eye_${side}_starry`, renderGoldStarryHD(eye, byId.get(`eye_${side}_starry`).bounds, HD_SCALE));
  }

  const hdIds = [
    'face_base', 'ear_R', 'ear_L', 'ear_R_earring', 'ear_L_earring', 'nose', 'neck_shadow',
    'eye_R_sclera', 'eye_R_lashes_upper', 'eye_R_lashes_lower', 'eye_R_crease', 'eye_R_closed',
    'eye_L_sclera', 'eye_L_lashes_upper', 'eye_L_lashes_lower', 'eye_L_crease', 'eye_L_closed',
    'brow_R', 'brow_L',
    'mouth_cavity', 'mouth_tongue', 'mouth_teeth', 'mouth_lip_open', 'mouth_pout', 'mouth_closed',
    'hair_side_R', 'hair_side_L', 'hair_bangs',
  ];
  for (const id of hdIds) {
    const meta = byId.get(id);
    const srcPng = partPngMap.get(id);
    if (!meta || !srcPng) continue;
    const isLineart = id.includes('lashes') || id.includes('brow') || id.includes('closed') || id.includes('lip') || id.includes('earring') || id.includes('hair');
    writeHD(id, upscaleRegionHD(srcPng, meta.bounds, HD_SCALE, isLineart));
  }

  console.log(`SUCCESS: Built Hyperion schema:2 HD rig (${rig.parts.length} parts, 4x HD head/face textures) -> ${TARGET_DIR}`);
} catch (err) {
  writer.abort();
  throw err;
}
