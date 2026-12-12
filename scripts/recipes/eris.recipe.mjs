import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PNG } from 'pngjs';
import {
  alphaBounds,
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
  'sheet_coat_upper.png',
  'sheet_coat_tails.png',
  'sheet_face_clean.png',
  'sheet_ears_earrings.png',
  'sheet_front_hair.png',
  'expr_happy_open.png',
  'expr_pout_starry.png',
];

const SRC_DIR = process.env.ERIS_SRC_DIR || path.join(REPO_ROOT, 'assets-src', 'eris');
const TARGET_DIR = path.join(REPO_ROOT, 'public', 'characters', 'eris');
const SANITY_OUT = process.env.ERIS_SANITY_OUT || null;

const W = 864;
const H = 1152;
const MID_X = 431.3;
const HD_SCALE = 4; // 4x supersampled HD textures for crisp face/eyes/mouth/hair even at 300% zoom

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
  const a = -0.5; // Catmull-Rom spline
  const x = Math.abs(t);
  if (x <= 1) return (a + 2) * x * x * x - (a + 3) * x * x + 1;
  if (x < 2) return a * x * x * x - 5 * a * x * x + 8 * a * x - 4 * a;
  return 0;
}

function sampleBicubic(png, fx, fy) {
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const dx = fx - x0;
  const dy = fy - y0;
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

function sampleBilinear(png, fx, fy) {
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const dx = fx - x0;
  const dy = fy - y0;
  let r = 0, g = 0, b = 0, a = 0;
  for (let oy = 0; oy <= 1; oy++) {
    const yy = clamp(y0 + oy, 0, png.height - 1);
    const wy = oy === 0 ? 1 - dy : dy;
    for (let ox = 0; ox <= 1; ox++) {
      const xx = clamp(x0 + ox, 0, png.width - 1);
      const wx = ox === 0 ? 1 - dx : dx;
      const w = wx * wy;
      const i = (yy * png.width + xx) * 4;
      const pa = png.data[i + 3] / 255;
      r += png.data[i] * pa * w;
      g += png.data[i + 1] * pa * w;
      b += png.data[i + 2] * pa * w;
      a += pa * w;
    }
  }
  if (a <= 0.002) return [0, 0, 0, 0];
  return [
    clamp(Math.round(r / a), 0, 255),
    clamp(Math.round(g / a), 0, 255),
    clamp(Math.round(b / a), 0, 255),
    clamp(Math.round(a * 255), 0, 255),
  ];
}

/** Upsample a cropped region from a canvas-space PNG to scale× HD with Catmull-Rom + subtle lineart crispness */
function upscaleRegionHD(png, bounds, scale = HD_SCALE, sharpenAlpha = false) {
  const hw = bounds.w * scale;
  const hh = bounds.h * scale;
  const out = createEmpty(hw, hh);
  for (let y = 0; y < hh; y++) {
    const fy = bounds.y + (y + 0.5) / scale - 0.5;
    for (let x = 0; x < hw; x++) {
      const fx = bounds.x + (x + 0.5) / scale - 0.5;
      let [r, g, b, a] = sampleBicubic(png, fx, fy);
      if (sharpenAlpha && a > 0 && a < 255) {
        // Slightly tighten soft 1px alpha ramp at 4x so zoomed lineart looks crisp, never blurry
        const af = a / 255;
        a = clamp(Math.round(smoothstep(0.18, 0.82, af) * 255), 0, 255);
      }
      const i = (y * hw + x) * 4;
      out.data[i] = r;
      out.data[i + 1] = g;
      out.data[i + 2] = b;
      out.data[i + 3] = a;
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
      if (Array.isArray(res)) {
        out.data[i] = res[0];
        out.data[i + 1] = res[1];
        out.data[i + 2] = res[2];
        out.data[i + 3] = res[3];
      } else {
        out.data[i] = src.data[i];
        out.data[i + 1] = src.data[i + 1];
        out.data[i + 2] = src.data[i + 2];
        out.data[i + 3] = typeof res === 'number' ? clamp(Math.round(res), 0, 255) : a;
      }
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

function getFaceTransformParams(faceRaw, master) {
  const srcB = alphaBounds(faceRaw, 12);
  const srcW = srcB.maxX - srcB.minX;
  const srcH = srcB.maxY - srcB.minY;
  const srcCx = (srcB.minX + srcB.maxX) * 0.5;

  const targetW = 81.5;
  const targetH = 114.5;
  const targetCx = MID_X;
  const targetBotY = 181.8;
  const targetTopY = targetBotY - targetH;

  let mr = 0, mg = 0, mb = 0, mn = 0;
  for (let y = 140; y <= 152; y++) {
    for (let x = 403; x <= 417; x++) {
      const i = (y * W + x) * 4;
      mr += master.data[i];
      mg += master.data[i + 1];
      mb += master.data[i + 2];
      mn++;
    }
  }
  mr /= mn; mg /= mn; mb /= mn;

  let fr = 0, fg = 0, fb = 0, fn = 0;
  for (let y = 370; y <= 410; y++) {
    for (let x = 350; x <= 410; x++) {
      const i = (y * W + x) * 4;
      fr += faceRaw.data[i];
      fg += faceRaw.data[i + 1];
      fb += faceRaw.data[i + 2];
      fn++;
    }
  }
  fr /= fn; fg /= fn; fb /= fn;

  return {
    srcB, srcW, srcH, srcCx,
    targetW, targetH, targetCx, targetTopY, targetBotY,
    skinRGB: [mr, mg, mb],
    scaleR: mr / fr, scaleG: mg / fg, scaleB: mb / fb,
  };
}

function buildFaceBase(faceRaw, fp) {
  const out = createEmpty(W, H);
  for (let y = Math.floor(fp.targetTopY) - 2; y <= Math.ceil(fp.targetBotY) + 2; y++) {
    for (let x = Math.floor(fp.targetCx - fp.targetW * 0.55); x <= Math.ceil(fp.targetCx + fp.targetW * 0.55); x++) {
      if (x < 0 || x >= W || y < 0 || y >= H) continue;
      const sx = fp.srcCx + ((x - fp.targetCx) / fp.targetW) * fp.srcW;
      const sy = fp.srcB.minY + ((y - fp.targetTopY) / fp.targetH) * fp.srcH;
      const [r, g, b, a] = sampleBilinear(faceRaw, sx, sy);
      if (a <= 2) continue;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const skinBlend = smoothstep(95, 165, lum);
      const i = (y * W + x) * 4;
      out.data[i] = clamp(Math.round(r * (1 - skinBlend) + r * fp.scaleR * skinBlend), 0, 255);
      out.data[i + 1] = clamp(Math.round(g * (1 - skinBlend) + g * fp.scaleG * skinBlend), 0, 255);
      out.data[i + 2] = clamp(Math.round(b * (1 - skinBlend) + b * fp.scaleB * skinBlend), 0, 255);
      out.data[i + 3] = a;
    }
  }
  return out;
}

/** Render face_base at native 4x HD directly from the high-res 275x390 sheet_face_clean.png (ZERO downscale loss!) */
function buildFaceBaseHD(faceRaw, fp, bounds, scale = HD_SCALE) {
  const hw = bounds.w * scale;
  const hh = bounds.h * scale;
  const out = createEmpty(hw, hh);
  for (let y = 0; y < hh; y++) {
    const cy = bounds.y + (y + 0.5) / scale - 0.5;
    const sy = fp.srcB.minY + ((cy - fp.targetTopY) / fp.targetH) * fp.srcH;
    for (let x = 0; x < hw; x++) {
      const cx = bounds.x + (x + 0.5) / scale - 0.5;
      const sx = fp.srcCx + ((cx - fp.targetCx) / fp.targetW) * fp.srcW;
      const [r, g, b, a] = sampleBicubic(faceRaw, sx, sy);
      if (a <= 2) continue;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const skinBlend = smoothstep(95, 165, lum);
      const i = (y * hw + x) * 4;
      out.data[i] = clamp(Math.round(r * (1 - skinBlend) + r * fp.scaleR * skinBlend), 0, 255);
      out.data[i + 1] = clamp(Math.round(g * (1 - skinBlend) + g * fp.scaleG * skinBlend), 0, 255);
      out.data[i + 2] = clamp(Math.round(b * (1 - skinBlend) + b * fp.scaleB * skinBlend), 0, 255);
      out.data[i + 3] = a;
    }
  }
  return out;
}

function colorMatchBodyNeck(bodyRaw, skinRGB) {
  const out = clonePng(bodyRaw);
  let nr = 0, ng = 0, nb = 0, nn = 0;
  for (let y = 152; y <= 178; y++) {
    for (let x = 423; x <= 440; x++) {
      const i = (y * W + x) * 4;
      if (bodyRaw.data[i + 3] > 200) {
        nr += bodyRaw.data[i];
        ng += bodyRaw.data[i + 1];
        nb += bodyRaw.data[i + 2];
        nn++;
      }
    }
  }
  if (nn > 0) {
    nr /= nn; ng /= nn; nb /= nn;
    const tr = skinRGB[0] * 0.94;
    const tg = skinRGB[1] * 0.92;
    const tb = skinRGB[2] * 0.92;
    const dr = tr - nr, dg = tg - ng, db = tb - nb;
    for (let y = 138; y <= 185; y++) {
      for (let x = 412; x <= 451; x++) {
        const i = (y * W + x) * 4;
        const a = out.data[i + 3];
        if (a < 10) continue;
        const r = out.data[i], g = out.data[i + 1], b = out.data[i + 2];
        const isSkin = r > 155 && r > g + 18 && r > b + 30 && b < 155;
        if (!isSkin) continue;
        const fade = 1 - smoothstep(181, 185, y);
        out.data[i] = clamp(Math.round(r + dr * fade), 0, 255);
        out.data[i + 1] = clamp(Math.round(g + dg * fade), 0, 255);
        out.data[i + 2] = clamp(Math.round(b + db * fade), 0, 255);
      }
    }
    // Remove dark horizontal top-cap outline on extended neck (y=138..148) & softly fade top
    for (let y = 138; y <= 152; y++) {
      for (let x = 408; x <= 454; x++) {
        const i = (y * W + x) * 4;
        if (out.data[i + 3] === 0) continue;
        const lum = 0.299 * out.data[i] + 0.587 * out.data[i + 1] + 0.114 * out.data[i + 2];
        if (y <= 145 && lum < 140) {
          out.data[i] = clamp(Math.round(tr), 0, 255);
          out.data[i + 1] = clamp(Math.round(tg), 0, 255);
          out.data[i + 2] = clamp(Math.round(tb), 0, 255);
        }
        if (y <= 148) {
          out.data[i + 3] = Math.round(out.data[i + 3] * smoothstep(139, 148, y));
        }
      }
    }
  }

  // Darken translucent grey sleeveless shoulder caps (y=212..276, outer shoulders) to solid matte black bodysuit
  for (let y = 210; y <= 276; y++) {
    for (let x = 330; x <= 532; x++) {
      const i = (y * W + x) * 4;
      const a = out.data[i + 3];
      if (a < 20) continue;
      // Only outer shoulder caps beyond the cyan chest seams
      const distMid = Math.abs(x - MID_X);
      if (distMid < 44) continue;
      const r = out.data[i], g = out.data[i + 1], b = out.data[i + 2];
      // Translucent grey-brown mesh pixels
      if (r > 52 && r < 145 && Math.abs(r - b) < 28 && g < 135) {
        out.data[i] = 30;
        out.data[i + 1] = 32;
        out.data[i + 2] = 40;
        out.data[i + 3] = Math.min(255, Math.round(a * 1.15));
      }
    }
  }
  return out;
}

function buildNeckShadow(bodyPng) {
  const out = createEmpty(W, H);
  const cx = MID_X;
  const topY = 178;
  const botY = 187;
  for (let y = topY; y <= botY; y++) {
    for (let x = 412; x <= 450; x++) {
      const i = (y * W + x) * 4;
      if (bodyPng.data[i + 3] < 30 || bodyPng.data[i] < 130) continue;
      const dx = (x - cx) / 17;
      const dy = (y - topY) / (botY - topY);
      const vCurve = dy - 0.25 * (1 - dx * dx);
      if (Math.abs(dx) > 1.05 || vCurve > 0.9) continue;
      const edgeX = 1 - smoothstep(0.65, 1.05, Math.abs(dx));
      const edgeY = (1 - smoothstep(0.45, 0.9, vCurve)) * smoothstep(-0.2, 0.2, dy);
      const a = clamp(Math.round(edgeX * edgeY * 140), 0, 255);
      if (a <= 2) continue;
      out.data[i] = 152;
      out.data[i + 1] = 104;
      out.data[i + 2] = 102;
      out.data[i + 3] = a;
    }
  }
  return out;
}

function extractUpperJacket(master, bodyPng, armsPng, backHairPng) {
  // 1:1 native-resolution isolation of Eris's upper white trench jacket + waist belt + rigid belt pouches
  const jacket = createEmpty(W, H);

  for (let y = 186; y <= 468; y++) {
    for (let x = 278; x <= 586; x++) {
      const i = (y * W + x) * 4;
      const ma = master.data[i + 3];
      if (ma < 10) continue;

      const r = master.data[i], g = master.data[i + 1], b = master.data[i + 2];
      const ba = bodyPng.data[i + 3];
      const aa = armsPng.data[i + 3];
      const ha = backHairPng.data[i + 3];

      const dBody = ba > 160 ? colorDist(master, bodyPng, i) : 999;
      const dArm = aa > 160 ? colorDist(master, armsPng, i) : 999;
      const dHair = ha > 160 ? colorDist(master, backHairPng, i) : 999;

      const inBeltBand = y >= 384 && y <= 438 && x >= 352 && x <= 510;
      const inPouchR = y >= 402 && y <= 466 && x >= 325 && x <= 376 && (dBody > 35 || (r < 95 && g < 95 && b < 110 && x < 366));
      const inPouchL = y >= 402 && y <= 466 && x >= 486 && x <= 540 && (dBody > 35 || (r < 95 && g < 95 && b < 110 && x > 496));

      const isWhiteCoat = r > 155 && g > 155 && b > 162;
      const isGoldTrim = r > 160 && g > 120 && b < 115 && r - b > 45;
      const isPauldronRegion = y >= 188 && y <= 316 && x >= 285 && x <= 578;
      const isLapelRegion = y >= 188 && y <= 425 && x >= 332 && x <= 530;

      if (y > 436 && !inPouchR && !inPouchL) continue;
      if (aa > 190 && dArm < 38 && y > 268 && !inBeltBand && !inPouchR && !inPouchL) continue;
      const inPauldronCap = y >= 210 && y <= 290 && ((x >= 286 && x <= 368) || (x >= 494 && x <= 576));
      if (!inPauldronCap && ha > 190 && dHair < 42 && !isWhiteCoat && !isGoldTrim && y < 390 && (x < 335 || x > 528 || y < 210)) continue;
      if (ba > 180 && dBody < 46 && !inBeltBand && !inPouchR && !inPouchL) continue;
      if (y < 230 && x >= 408 && x <= 454 && dBody < 90) continue;

      if (inBeltBand || inPouchR || inPouchL || isPauldronRegion || isLapelRegion) {
        const isUnderArmHair = y > 280 && y < 405 && (x < 342 || x > 520);
        if (isUnderArmHair && !inPouchR && !inPouchL) continue;
        if (y > 426 && x > 382 && x < 480 && ba > 200 && dBody < 55) continue;
        jacket.data[i] = r;
        jacket.data[i + 1] = g;
        jacket.data[i + 2] = b;
        jacket.data[i + 3] = ma;
      }
    }
  }
  return removeSmallComponents(jacket, 140, 12);
}

function splitCoatTails(coatTailsPng, master, bodyPng) {
  const coatBack = createEmpty(W, H);
  const coatFront = createEmpty(W, H);

  for (let y = 404; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const a = coatTailsPng.data[i + 3];
      if (a < 6) continue;
      const r = coatTailsPng.data[i], g = coatTailsPng.data[i + 1], b = coatTailsPng.data[i + 2];

      const isTealLining = (b > r + 20 && g > r + 10) || (r < 75 && g < 120 && b < 140 && b >= r + 8);
      const overlapBody = bodyPng.data[i + 3] > 60;
      const masterIsWhite = master.data[i] > 175 && master.data[i + 1] > 175 && master.data[i + 2] > 180;

      coatBack.data[i] = r;
      coatBack.data[i + 1] = g;
      coatBack.data[i + 2] = b;
      coatBack.data[i + 3] = a;

      const allowFrontOverHip = y < 515 && masterIsWhite && (x < 372 || x > 492);
      if (!isTealLining && (!overlapBody || allowFrontOverHip)) {
        coatFront.data[i] = r;
        coatFront.data[i + 1] = g;
        coatFront.data[i + 2] = b;
        coatFront.data[i + 3] = a;
      }
    }
  }
  return {
    coatBack: removeSmallComponents(coatBack, 120, 12),
    coatFront: removeSmallComponents(coatFront, 120, 12),
  };
}

function splitFrontHair(frontHairPng, earsRaw) {
  // End ALL front hair / side locks cleanly above collar level (y <= 184) so ZERO dark hair chunks
  // ever clip across Eris's crisp white shoulders/pauldrons! (Long wavy lower hair lives cleanly in back_hair!)
  const hairpin = createEmpty(W, H);
  const sideR = createEmpty(W, H);
  const sideL = createEmpty(W, H);
  const bangs = createEmpty(W, H);

  for (let y = 25; y <= 186; y++) {
    for (let x = 325; x <= 525; x++) {
      const i = (y * W + x) * 4;
      let a = frontHairPng.data[i + 3];
      if (a < 6) continue;
      const r = frontHairPng.data[i], g = frontHairPng.data[i + 1], b = frontHairPng.data[i + 2];

      // Carve clean window where Eris's dangling gold earrings hang (y >= 144)
      if (y >= 144 && earsRaw.data[i + 3] > 20) continue;

      // Smoothly taper off any stray lower hair tails above the collar (y=164..184) so shoulders stay 100% spotless
      if (y > 162) {
        const taper = 1 - smoothstep(162, 184, y);
        a = Math.round(a * taper);
        if (a < 6) continue;
      }

      // 1. Gold temple hairpin on viewer's left temple (exclusively in hair_bangs_pin — never doubled!)
      const isGold = x >= 355 && x <= 386 && y >= 78 && y <= 112 && r > 125 && g > 85 && r - b > 36;
      if (isGold) {
        hairpin.data[i] = r; hairpin.data[i + 1] = g; hairpin.data[i + 2] = b; hairpin.data[i + 3] = a;
        continue;
      }

      // 2. Framing side locks tucked cleanly under bangs from y=98
      if (x < 394 && y >= 98) {
        const t = smoothstep(98, 122, y);
        const sa = Math.round(a * t);
        const ba = Math.round(a * (1 - smoothstep(118, 134, y)));
        if (sa > 4) {
          sideR.data[i] = r; sideR.data[i + 1] = g; sideR.data[i + 2] = b; sideR.data[i + 3] = sa;
        }
        if (ba > 4) {
          bangs.data[i] = r; bangs.data[i + 1] = g; bangs.data[i + 2] = b; bangs.data[i + 3] = ba;
        }
        continue;
      }
      if (x > 468 && y >= 98) {
        const t = smoothstep(98, 122, y);
        const sa = Math.round(a * t);
        const ba = Math.round(a * (1 - smoothstep(118, 134, y)));
        if (sa > 4) {
          sideL.data[i] = r; sideL.data[i + 1] = g; sideL.data[i + 2] = b; sideL.data[i + 3] = sa;
        }
        if (ba > 4) {
          bangs.data[i] = r; bangs.data[i + 1] = g; bangs.data[i + 2] = b; bangs.data[i + 3] = ba;
        }
        continue;
      }

      // 3. Unified crown dome + sweeping diagonal front bangs
      bangs.data[i] = r; bangs.data[i + 1] = g; bangs.data[i + 2] = b; bangs.data[i + 3] = a;
    }
  }
  return {
    hairpin: removeSmallComponents(hairpin, 20, 12),
    sideR: removeSmallComponents(sideR, 40, 12),
    sideL: removeSmallComponents(sideL, 40, 12),
    bangs: removeSmallComponents(bangs, 80, 12),
  };
}

function extractNose(master, skinRGB) {
  const nose = createEmpty(W, H);
  const [sr, sg, sb] = skinRGB;
  for (let y = 132; y <= 149; y++) {
    for (let x = 425; x <= 438; x++) {
      const i = (y * W + x) * 4;
      const r = master.data[i], g = master.data[i + 1], b = master.data[i + 2];
      const diff = Math.abs(r - sr) + Math.abs(g - sg) + Math.abs(b - sb);
      if (b > r + 5) continue;
      if (diff > 18) {
        nose.data[i] = r;
        nose.data[i + 1] = g;
        nose.data[i + 2] = b;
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
      if (lum < 165 && diff > 45) {
        brow.data[i] = r;
        brow.data[i + 1] = g;
        brow.data[i + 2] = b;
        brow.data[i + 3] = clamp(Math.round((diff - 35) * 2.2), 0, 255);
      }
    }
  }
  return brow;
}

function extractEyeSuite(master, exprHappy, exprPout, frontHairPng, skinRGB, side) {
  const isL = side === 'L';
  const cx = isL ? 454.1 : 408.5;
  const cy = isL ? 124.7 : 124.9;
  const xMin = isL ? 440 : 393;
  const xMax = isL ? 470 : 423;
  const yMin = 114;
  const yMax = 132;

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
      if (skinDiff < 22 && r > g + 8 && r > b + 15) continue;

      const blueChroma = b - r;
      const isWhiteSclera = lum > 175 && Math.abs(r - b) < 34 && b > 170 && y >= cy - 4.5 && y <= cy + 4.5;
      const isBlueIris = blueChroma > 16 && b > 85 && Math.abs(x - cx) <= 9.5 && y >= cy - 5.5 && y <= cy + 5.5;
      const isCrease = y <= cy - 6.8 && lum > 70 && lum < 195 && r >= b - 10;
      const isLowerLash = !isBlueIris && !isWhiteSclera && y >= cy + 2.8 && y <= cy + 6.5 && Math.abs(x - cx) <= 11 && lum < 195 && skinDiff > 24;
      const isUpperLash = !isBlueIris && !isWhiteSclera && y < cy + 2.8 && lum < 150 && skinDiff > 35;

      if (isWhiteSclera || isBlueIris) {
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
      sclera.data[i] = Math.round(252 - shadow * 30);
      sclera.data[i + 1] = Math.round(253 - shadow * 24);
      sclera.data[i + 2] = Math.round(255 - shadow * 10);
      sclera.data[i + 3] = y === tY ? 215 : y === bY ? 225 : 255;
    }
  }

  const rx = 6.4, ry = 5.1;
  for (let y = Math.floor(cy - ry - 2); y <= Math.ceil(cy + ry + 2); y++) {
    for (let x = Math.floor(cx - rx - 2); x <= Math.ceil(cx + rx + 2); x++) {
      const dx = (x - cx) / rx, dy = (y - cy) / ry;
      const d = Math.hypot(dx, dy);
      if (d > 1.08) continue;
      const i = (y * W + x) * 4;
      const edgeA = 1 - smoothstep(0.84, 1.08, d);
      iris.data[i] = 48; iris.data[i + 1] = 132; iris.data[i + 2] = 232;
      iris.data[i + 3] = clamp(Math.round(edgeA * 255), 0, 255);
      if (dy > 0.12 && d < 0.88) {
        const gMask = smoothstep(0.12, 0.55, dy) * (1 - smoothstep(0.55, 0.88, d));
        const ga = clamp(Math.round(gMask * 210), 0, 255);
        if (ga > 4) {
          irisGlow.data[i] = 125; irisGlow.data[i + 1] = 228; irisGlow.data[i + 2] = 255; irisGlow.data[i + 3] = ga;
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
  drawSpot(hlMain, cx - 2.6, cy - 1.9, 2.1, [255, 255, 255], 255);
  drawSpot(hlSub, cx + 2.8, cy + 2.1, 1.35, [215, 245, 255], 235);

  for (let y = Math.floor(cy - 6); y <= Math.ceil(cy + 6); y++) {
    for (let x = Math.floor(cx - 6); x <= Math.ceil(cx + 6); x++) {
      const dx = Math.abs(x - cx), dy = Math.abs(y - cy);
      const starDist = Math.min(Math.hypot(dx * 0.45, dy * 1.65), Math.hypot(dx * 1.65, dy * 0.45));
      const core = Math.hypot(dx, dy);
      const val = Math.max(1 - smoothstep(0.6, 2.8, starDist), (1 - smoothstep(0.5, 2.2, core)) * 0.9);
      const a = clamp(Math.round(val * 255), 0, 255);
      if (a > 6) {
        const i = (y * W + x) * 4;
        starry.data[i] = 225; starry.data[i + 1] = 248; starry.data[i + 2] = 255; starry.data[i + 3] = a;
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
      if (lum < 150 && diff > 60) {
        closed.data[i] = r; closed.data[i + 1] = g; closed.data[i + 2] = b;
        closed.data[i + 3] = clamp(Math.round((diff - 45) * 2.5), 0, 255);
      }
    }
  }

  return {
    cx, cy, rx, ry,
    sclera, iris, irisGlow, hlMain, hlSub, starry,
    lashesUpper, lashesLower, crease, closed,
  };
}

/** Vector-crisp 4x HD procedural renderers for sapphire iris, cyan glow, glossy highlights & 4-point starry overlay */
function renderIrisHD(eye, bounds, scale = HD_SCALE) {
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
      const rim = smoothstep(0.74, 0.96, d);
      const upperShade = clamp((0.18 - dy) * 0.95, 0, 1);
      // Subtle radial anime iris fibers
      const ang = Math.atan2(dy, dx);
      const fiber = Math.sin(ang * 14) * 0.055 * (1 - pupil) * (1 - rim);
      let r = 28 + (1 - upperShade) * 46 - rim * 20 + fiber * 40;
      let g = 98 + (1 - upperShade) * 92 - rim * 56 + fiber * 75;
      let b = 210 + (1 - upperShade) * 45 - rim * 85 + fiber * 50;
      // Deep sapphire-navy pupil
      r = r * (1 - pupil * 0.85) + 12 * (pupil * 0.85);
      g = g * (1 - pupil * 0.85) + 22 * (pupil * 0.85);
      b = b * (1 - pupil * 0.85) + 58 * (pupil * 0.85);
      const i = (y * hw + x) * 4;
      out.data[i] = clamp(Math.round(r), 0, 255);
      out.data[i + 1] = clamp(Math.round(g), 0, 255);
      out.data[i + 2] = clamp(Math.round(b), 0, 255);
      out.data[i + 3] = clamp(Math.round(edgeA * 255), 0, 255);
    }
  }
  return out;
}

function renderIrisGlowHD(eye, bounds, scale = HD_SCALE) {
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
      out.data[i] = 135; out.data[i + 1] = 234; out.data[i + 2] = 255; out.data[i + 3] = a;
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

function renderStarryHD(eye, bounds, scale = HD_SCALE) {
  const hw = bounds.w * scale, hh = bounds.h * scale;
  const out = createEmpty(hw, hh);
  for (let y = 0; y < hh; y++) {
    const fy = bounds.y + (y + 0.5) / scale - 0.5;
    const dy = Math.abs(fy - eye.cy);
    for (let x = 0; x < hw; x++) {
      const fx = bounds.x + (x + 0.5) / scale - 0.5;
      const dx = Math.abs(fx - eye.cx);
      // Razor-sharp 4-point anime star sparkle at 4x resolution
      const star = Math.min(Math.hypot(dx * 0.42, dy * 1.85), Math.hypot(dx * 1.85, dy * 0.42));
      const core = Math.hypot(dx, dy);
      const v = Math.max(1 - smoothstep(0.45, 2.5, star), (1 - smoothstep(0.4, 2.0, core)) * 0.95);
      const a = clamp(Math.round(v * 255), 0, 255);
      if (a <= 2) continue;
      const i = (y * hw + x) * 4;
      out.data[i] = clamp(Math.round(212 + v * 43), 0, 255);
      out.data[i + 1] = clamp(Math.round(244 + v * 11), 0, 255);
      out.data[i + 2] = 255;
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

  for (let y = 153; y <= 169; y++) {
    for (let x = 416; x <= 447; x++) {
      const i = (y * W + x) * 4;
      const r = master.data[i], g = master.data[i + 1], b = master.data[i + 2];
      const diff = (sr - r) + (sg - g) + (sb - b);
      if (diff > 28) {
        closed.data[i] = r; closed.data[i + 1] = g; closed.data[i + 2] = b;
        closed.data[i + 3] = clamp(Math.round((diff - 22) * 3.4), 0, 255);
      }
    }
  }

  let openMinX = W, openMaxX = 0, openMinY = H, openMaxY = 0;
  const openMask = new Uint8Array(W * H);
  for (let y = 151; y <= 169; y++) {
    for (let x = 415; x <= 448; x++) {
      const i = (y * W + x) * 4;
      const r = exprHappy.data[i], g = exprHappy.data[i + 1], b = exprHappy.data[i + 2];
      const dMaster = colorDist(exprHappy, master, i);
      const diffSkin = Math.abs(r - sr) + Math.abs(g - sg) + Math.abs(b - sb);
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const isTeeth = lum > 205 && Math.abs(r - b) < 28 && y <= 161;
      if (dMaster > 30 && (diffSkin > 36 || isTeeth)) {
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

  for (let y = 153; y <= 170; y++) {
    for (let x = 418; x <= 444; x++) {
      const i = (y * W + x) * 4;
      const r = exprPout.data[i], g = exprPout.data[i + 1], b = exprPout.data[i + 2];
      const dMaster = colorDist(exprPout, master, i);
      const diffSkin = (sr - r) + (sg - g) + (sb - b);
      if (dMaster > 28 && diffSkin > 30) {
        pout.data[i] = r; pout.data[i + 1] = g; pout.data[i + 2] = b;
        pout.data[i + 3] = clamp(Math.round((diffSkin - 20) * 3.5), 0, 255);
      }
    }
  }

  return {
    closed: removeSmallComponents(closed, 12, 16),
    cavity: removeSmallComponents(cavity, 25, 16),
    teeth: removeSmallComponents(teeth, 10, 16),
    tongue: removeSmallComponents(tongue, 15, 16),
    lipOpen: removeSmallComponents(lipOpen, 12, 16),
    pout: removeSmallComponents(pout, 15, 16),
    mouthY: +(openMidY || 160).toFixed(1),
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

const fp = getFaceTransformParams(faceRaw, master);
const faceBase = buildFaceBase(faceRaw, fp);
const bodyInner = colorMatchBodyNeck(bodyRaw, fp.skinRGB);
const neckShadow = buildNeckShadow(bodyInner);
const armR = copyMask(armsRaw, (x) => x < MID_X);
const armL = copyMask(armsRaw, (x) => x >= MID_X);
const { coatBack, coatFront } = splitCoatTails(coatTailsRaw, master, bodyInner);
const jacket = extractUpperJacket(master, bodyInner, armsRaw, backHair);

const earR = copyMask(earsRaw, (x, y) => x < MID_X && y <= 152);
const earL = copyMask(earsRaw, (x, y) => x >= MID_X && y <= 152);
const earringR = copyMask(earsRaw, (x, y) => x < MID_X && y >= 150);
const earringL = copyMask(earsRaw, (x, y) => x >= MID_X && y >= 150);

const nose = extractNose(master, fp.skinRGB);
const eyeR = extractEyeSuite(master, exprHappy, exprPout, frontHairRaw, fp.skinRGB, 'R');
const eyeL = extractEyeSuite(master, exprHappy, exprPout, frontHairRaw, fp.skinRGB, 'L');
const browR = extractEyebrow(master, frontHairRaw, 388, 424, 102, 117, fp.skinRGB);
const browL = extractEyebrow(master, frontHairRaw, 439, 474, 102, 117, fp.skinRGB);
const mouth = extractMouthSuite(master, exprHappy, exprPout, fp.skinRGB);
const { hairpin, sideR, sideL, bangs } = splitFrontHair(frontHairRaw, earsRaw);

const partPngMap = new Map();
const reg = (writer, cfg) => {
  partPngMap.set(cfg.id, cfg.png);
  writer.registerPart(cfg);
};

const writer = createAtomicPackWriter(TARGET_DIR, 'eris', W, H);
try {
  // Back Hair & Rear Coat Lining
  reg(writer, { id: 'back_hair', name: 'Back Hair (Wavy Navy-Cyan)', nameZh: '波浪青蓝背发', group: 'hair', png: backHair, pivotPx: [MID_X, 112], meshCols: 16, meshRows: 14 });
  reg(writer, { id: 'skirt_coat_back', name: 'Trench Coat Teal Lining', nameZh: '风衣青色内衬摆', group: 'body', png: coatBack, pivotPx: [MID_X, 418], meshCols: 16, meshRows: 14 });

  // Arms (anatomical shoulder ball-joint pivots tucked behind pauldrons)
  reg(writer, { id: 'arm_R', name: 'Right Arm & Sleeve', nameZh: '右臂与战术袖', group: 'body', png: armR, pivotPx: [358, 232], meshCols: 10, meshRows: 14 });
  reg(writer, { id: 'arm_L', name: 'Left Arm & Sleeve', nameZh: '左臂与战术袖', group: 'body', png: armL, pivotPx: [505, 232], meshCols: 10, meshRows: 14 });

  // Inner Body + Extended Neck & Neck Shadow
  reg(writer, { id: 'body_inner', name: 'Inner Tactical Bodysuit & Boots', nameZh: '紧身战术内搭与延伸颈', group: 'body', png: bodyInner, pivotPx: [MID_X, 480], meshCols: 16, meshRows: 36 });
  reg(writer, { id: 'neck_shadow', name: 'Dynamic Chin Shadow', nameZh: '动态下颌颈影', group: 'body', png: neckShadow, pivotPx: [MID_X, 183], meshCols: 6, meshRows: 4, clipBy: 'body_inner' });

  // Lower Flaring Coat Front Flaps & Upper White Trench Jacket (belt pouches integrated rigidly)
  reg(writer, { id: 'skirt_pleated', name: 'Flaring Trench Coat Tails', nameZh: '白色长风衣下摆', group: 'body', png: coatFront, pivotPx: [MID_X, 418], meshCols: 16, meshRows: 14 });
  reg(writer, { id: 'jacket_torso', name: 'White Tactical Trench Jacket', nameZh: '白色高领战术外套', group: 'body', png: jacket, pivotPx: [MID_X, 250], meshCols: 14, meshRows: 12 });

  // Ears & Iconic Gold Diamond Earrings (behind face_base so negative X parallax tucks behind cheeks)
  reg(writer, { id: 'ear_R', name: 'Right Ear', nameZh: '右耳', group: 'head', png: earR, pivotPx: [389, 136], meshCols: 4, meshRows: 4 });
  reg(writer, { id: 'ear_L', name: 'Left Ear', nameZh: '左耳', group: 'head', png: earL, pivotPx: [473, 136], meshCols: 4, meshRows: 4 });
  reg(writer, { id: 'ear_R_earring', name: 'Right Gold Diamond Earring', nameZh: '右菱形金耳坠', group: 'head', png: earringR, pivotPx: [391, 152], meshCols: 4, meshRows: 6 });
  reg(writer, { id: 'ear_L_earring', name: 'Left Gold Diamond Earring', nameZh: '左菱形金耳坠', group: 'head', png: earringL, pivotPx: [471, 152], meshCols: 4, meshRows: 6 });

  // Clean Earless Face Base & Nose
  reg(writer, { id: 'face_base', name: 'Earless Face Base', nameZh: '无耳干净脸底', group: 'head', png: faceBase, pivotPx: [MID_X, 136], meshCols: 14, meshRows: 14 });
  reg(writer, { id: 'nose', name: 'Nose Tip', nameZh: '鼻尖立体影', group: 'face', png: nose, pivotPx: [MID_X, 141], meshCols: 2, meshRows: 2 });

  // Right Eye 10-Part Jelly Suite
  reg(writer, { id: 'eye_R_sclera', name: 'Right Sclera (Stencil)', nameZh: '右眼白（蒙版）', group: 'face', png: eyeR.sclera, pivotPx: [eyeR.cx, eyeR.cy], meshCols: 8, meshRows: 4 });
  reg(writer, { id: 'eye_R_iris', name: 'Right Sapphire Iris', nameZh: '右蓝宝石虹膜', group: 'face', png: eyeR.iris, pivotPx: [eyeR.cx, eyeR.cy], meshCols: 6, meshRows: 6, clipBy: 'eye_R_sclera' });
  reg(writer, { id: 'eye_R_iris_glow', name: 'Right Iris Cyan Glow', nameZh: '右虹膜青光', group: 'face', png: eyeR.irisGlow, pivotPx: [eyeR.cx, eyeR.cy + 2.5], meshCols: 4, meshRows: 4, clipBy: 'eye_R_sclera' });
  reg(writer, { id: 'eye_R_highlight_sub', name: 'Right Sub Highlight', nameZh: '右眼副高光', group: 'face', png: eyeR.hlSub, pivotPx: [eyeR.cx + 2.5, eyeR.cy + 2], meshCols: 4, meshRows: 4, clipBy: 'eye_R_sclera' });
  reg(writer, { id: 'eye_R_highlight_main', name: 'Right Main Highlight', nameZh: '右眼主高光', group: 'face', png: eyeR.hlMain, pivotPx: [eyeR.cx - 2.5, eyeR.cy - 2], meshCols: 4, meshRows: 4, clipBy: 'eye_R_sclera' });
  reg(writer, { id: 'eye_R_starry', name: 'Right Starry Overlay', nameZh: '右星星眼叠层', group: 'face', png: eyeR.starry, pivotPx: [eyeR.cx, eyeR.cy], meshCols: 4, meshRows: 4, clipBy: 'eye_R_sclera', includeInSanity: false });
  reg(writer, { id: 'eye_R_lashes_lower', name: 'Right Lower Lashes', nameZh: '右下睫毛', group: 'face', png: eyeR.lashesLower, pivotPx: [eyeR.cx, eyeR.cy + 5.5], meshCols: 6, meshRows: 2 });
  reg(writer, { id: 'eye_R_lashes_upper', name: 'Right Upper Lashes', nameZh: '右上睫毛', group: 'face', png: eyeR.lashesUpper, pivotPx: [eyeR.cx, eyeR.cy - 5], meshCols: 10, meshRows: 4 });
  reg(writer, { id: 'eye_R_crease', name: 'Right Eyelid Crease', nameZh: '右双眼皮褶', group: 'face', png: eyeR.crease, pivotPx: [eyeR.cx, eyeR.cy - 9], meshCols: 6, meshRows: 2 });
  reg(writer, { id: 'eye_R_closed', name: 'Right Closed Smile Eye', nameZh: '右微笑闭眼', group: 'face', png: eyeR.closed, pivotPx: [eyeR.cx, eyeR.cy], meshCols: 8, meshRows: 4, includeInSanity: false });

  // Left Eye 10-Part Jelly Suite
  reg(writer, { id: 'eye_L_sclera', name: 'Left Sclera (Stencil)', nameZh: '左眼白（蒙版）', group: 'face', png: eyeL.sclera, pivotPx: [eyeL.cx, eyeL.cy], meshCols: 8, meshRows: 4 });
  reg(writer, { id: 'eye_L_iris', name: 'Left Sapphire Iris', nameZh: '左蓝宝石虹膜', group: 'face', png: eyeL.iris, pivotPx: [eyeL.cx, eyeL.cy], meshCols: 6, meshRows: 6, clipBy: 'eye_L_sclera' });
  reg(writer, { id: 'eye_L_iris_glow', name: 'Left Iris Cyan Glow', nameZh: '左虹膜青光', group: 'face', png: eyeL.irisGlow, pivotPx: [eyeL.cx, eyeL.cy + 2.5], meshCols: 4, meshRows: 4, clipBy: 'eye_L_sclera' });
  reg(writer, { id: 'eye_L_highlight_sub', name: 'Left Sub Highlight', nameZh: '左眼副高光', group: 'face', png: eyeL.hlSub, pivotPx: [eyeL.cx + 2.5, eyeL.cy + 2], meshCols: 4, meshRows: 4, clipBy: 'eye_L_sclera' });
  reg(writer, { id: 'eye_L_highlight_main', name: 'Left Main Highlight', nameZh: '左眼主高光', group: 'face', png: eyeL.hlMain, pivotPx: [eyeL.cx - 2.5, eyeL.cy - 2], meshCols: 4, meshRows: 4, clipBy: 'eye_L_sclera' });
  reg(writer, { id: 'eye_L_starry', name: 'Left Starry Overlay', nameZh: '左星星眼叠层', group: 'face', png: eyeL.starry, pivotPx: [eyeL.cx, eyeL.cy], meshCols: 4, meshRows: 4, clipBy: 'eye_L_sclera', includeInSanity: false });
  reg(writer, { id: 'eye_L_lashes_lower', name: 'Left Lower Lashes', nameZh: '左下睫毛', group: 'face', png: eyeL.lashesLower, pivotPx: [eyeL.cx, eyeL.cy + 5.5], meshCols: 6, meshRows: 2 });
  reg(writer, { id: 'eye_L_lashes_upper', name: 'Left Upper Lashes', nameZh: '左上睫毛', group: 'face', png: eyeL.lashesUpper, pivotPx: [eyeL.cx, eyeL.cy - 5], meshCols: 10, meshRows: 4 });
  reg(writer, { id: 'eye_L_crease', name: 'Left Eyelid Crease', nameZh: '左双眼皮褶', group: 'face', png: eyeL.crease, pivotPx: [eyeL.cx, eyeL.cy - 9], meshCols: 6, meshRows: 2 });
  reg(writer, { id: 'eye_L_closed', name: 'Left Closed Smile Eye', nameZh: '左微笑闭眼', group: 'face', png: eyeL.closed, pivotPx: [eyeL.cx, eyeL.cy], meshCols: 8, meshRows: 4, includeInSanity: false });

  // Brows
  reg(writer, { id: 'brow_R', name: 'Right Eyebrow', nameZh: '右眉', group: 'face', png: browR, pivotPx: [408.5, 111], meshCols: 8, meshRows: 2 });
  reg(writer, { id: 'brow_L', name: 'Left Eyebrow', nameZh: '左眉', group: 'face', png: browL, pivotPx: [454.5, 111], meshCols: 8, meshRows: 2 });

  // 6-Layer AIUEO / VBridger Mouth
  reg(writer, { id: 'mouth_cavity', name: 'Mouth Cavity (Stencil)', nameZh: '口腔底色（蒙版）', group: 'face', png: mouth.cavity, pivotPx: [MID_X, mouth.mouthY], meshCols: 8, meshRows: 6, includeInSanity: false });
  reg(writer, { id: 'mouth_tongue', name: 'Tongue', nameZh: '粉红舌头', group: 'face', png: mouth.tongue, pivotPx: [MID_X, mouth.mouthY + 3], meshCols: 6, meshRows: 4, clipBy: 'mouth_cavity', includeInSanity: false });
  reg(writer, { id: 'mouth_teeth', name: 'Upper Teeth', nameZh: '洁白上牙', group: 'face', png: mouth.teeth, pivotPx: [MID_X, mouth.mouthY - 4], meshCols: 6, meshRows: 2, clipBy: 'mouth_cavity', includeInSanity: false });
  reg(writer, { id: 'mouth_lip_open', name: 'Open Lip Outline', nameZh: '张口唇线', group: 'face', png: mouth.lipOpen, pivotPx: [MID_X, mouth.mouthY], meshCols: 8, meshRows: 6, includeInSanity: false });
  reg(writer, { id: 'mouth_pout', name: 'Pout / O Mouth', nameZh: '嘟嘴 O 型口', group: 'face', png: mouth.pout, pivotPx: [MID_X, mouth.mouthY], meshCols: 6, meshRows: 4, includeInSanity: false });
  reg(writer, { id: 'mouth_closed', name: 'Closed Confident Smile', nameZh: '自信微笑闭口', group: 'face', png: mouth.closed, pivotPx: [MID_X, 160], meshCols: 6, meshRows: 2 });

  // Front Hair, Framing Side Locks & Temple Hairpin (hair_bangs_pin rides exact HAIR_BANGS transform -> 0px slide!)
  reg(writer, { id: 'hair_side_R', name: 'Right Side Hair Lock', nameZh: '右侧波浪鬓角', group: 'hair', png: sideR, pivotPx: [382, 102], meshCols: 10, meshRows: 14 });
  reg(writer, { id: 'hair_side_L', name: 'Left Side Hair Lock', nameZh: '左侧波浪鬓角', group: 'hair', png: sideL, pivotPx: [480, 102], meshCols: 10, meshRows: 14 });
  reg(writer, { id: 'hair_bangs', name: 'Front Bangs & Crown', nameZh: '斜分刘海与冠发', group: 'hair', png: bangs, pivotPx: [MID_X, 62], meshCols: 14, meshRows: 12 });
  reg(writer, { id: 'hair_bangs_pin', name: 'Gold Temple Hairpin', nameZh: '金色几何发夹', group: 'accessory', png: hairpin, pivotPx: [374, 96], meshCols: 6, meshRows: 4 });

  writer.writeAvatar(buildAvatar(master));

  const rig = writer.commit(
    {
      modelName: 'Eris · ITHAKA 01 NB3 Live2D',
      version: '1.1.0-nb3-rgba-hd',
      headPivot: [MID_X, 182.0],
      neckPivot: [MID_X, 206.0],
      eyeLCenter: [eyeL.cx, eyeL.cy],
      eyeRCenter: [eyeR.cx, eyeR.cy],
      mouthCenter: [MID_X, mouth.mouthY],
      bust: { left: [462, 294], right: [400, 294], radius: [38, 42], amount: 0.72 },
    },
    SANITY_OUT
  );

  // --- Post-pass: Upgrade head/face/eye/mouth/ear/front-hair PNG textures to 4x HD supersampled mipmapped assets ---
  const partsDir = path.join(TARGET_DIR, 'parts');
  const writeHD = (id, png) => fs.writeFileSync(path.join(partsDir, `${id}.png`), PNG.sync.write(png));
  const byId = new Map(rig.parts.map((p) => [p.id, p]));

  // 1. Native hi-res face_base straight from 275x390 sheet_face_clean.png (ZERO downscale pixelation!)
  writeHD('face_base', buildFaceBaseHD(faceRaw, fp, byId.get('face_base').bounds, HD_SCALE));

  // 2. Analytical 4x vector-crisp eye irises, glows, highlights & 4-point starry overlays
  for (const [side, eye] of [['R', eyeR], ['L', eyeL]]) {
    writeHD(`eye_${side}_iris`, renderIrisHD(eye, byId.get(`eye_${side}_iris`).bounds, HD_SCALE));
    writeHD(`eye_${side}_iris_glow`, renderIrisGlowHD(eye, byId.get(`eye_${side}_iris_glow`).bounds, HD_SCALE));
    writeHD(`eye_${side}_highlight_main`, renderSpotHD(eye.cx - 2.6, eye.cy - 1.9, 2.0, [255, 255, 255], 255, byId.get(`eye_${side}_highlight_main`).bounds, HD_SCALE));
    writeHD(`eye_${side}_highlight_sub`, renderSpotHD(eye.cx + 2.8, eye.cy + 2.1, 1.3, [220, 248, 255], 240, byId.get(`eye_${side}_highlight_sub`).bounds, HD_SCALE));
    writeHD(`eye_${side}_starry`, renderStarryHD(eye, byId.get(`eye_${side}_starry`).bounds, HD_SCALE));
  }

  // 3. Catmull-Rom 4x HD upscaled + crisp anti-aliased lineart for all remaining head/face/ear/hair layers
  const hdSharpenIds = [
    'ear_R', 'ear_L', 'ear_R_earring', 'ear_L_earring', 'nose', 'neck_shadow',
    'eye_R_sclera', 'eye_R_lashes_upper', 'eye_R_lashes_lower', 'eye_R_crease', 'eye_R_closed',
    'eye_L_sclera', 'eye_L_lashes_upper', 'eye_L_lashes_lower', 'eye_L_crease', 'eye_L_closed',
    'brow_R', 'brow_L',
    'mouth_cavity', 'mouth_tongue', 'mouth_teeth', 'mouth_lip_open', 'mouth_pout', 'mouth_closed',
    'hair_side_R', 'hair_side_L', 'hair_bangs', 'hair_bangs_pin',
  ];
  for (const id of hdSharpenIds) {
    const meta = byId.get(id);
    const srcPng = partPngMap.get(id);
    if (!meta || !srcPng) continue;
    const isLineart = id.includes('lashes') || id.includes('brow') || id.includes('closed') || id.includes('lip') || id.includes('earring') || id.includes('hair');
    writeHD(id, upscaleRegionHD(srcPng, meta.bounds, HD_SCALE, isLineart));
  }

  console.log(`SUCCESS: Built Eris schema:2 HD rig (${rig.parts.length} parts, 4x HD head/face textures) -> ${TARGET_DIR}`);
} catch (err) {
  writer.abort();
  throw err;
}
