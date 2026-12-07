#!/usr/bin/env node
'use strict';
/**
 * MeasureUp (Delta Dana / Delta Dave) Pure Zero-Dependency Visual Brand Kit Generator
 *
 * Uses ONLY Node.js built-ins (`node:fs`, `node:path`, `node:zlib`) — zero npm packages,
 * zero Pillow/ImageMagick dependency — to deterministically generate MeasureUp's complete
 * Dual Adaptive (**Ledger Light** default / **Terminal Slate Dark**) vendored brand kit
 * honoring Didot `C✦` / `Crew✦` North Star house harmony + geometric Delta (`Δ`),
 * confidence-interval caliper (`dana`), and dual-arm SRM balance bar (`dave`) motifs.
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// 1. Dual Adaptive Palettes (Ledger Light Default <-> Terminal Slate Dark)
// ---------------------------------------------------------------------------

const PALETTES = {
  dana: {
    light: {
      name: 'Ledger Light',
      bg0: '#F8FAFC',
      bg1: '#EFF6FF',
      card: '#FFFFFF',
      ink: '#0F172A',
      inkMuted: '#475569',
      primary: '#0F766E',
      secondary: '#0284C7',
      grid: '#CBD5E1',
      border: '#CBD5E1',
      star: '#0284C7',
      starGlow: '#0F766E',
      badgeBg: '#FFFFFF',
      badgeLeftBg: '#0F172A',
      badgeLeftInk: '#F8FAFC',
      accentSoft: '#CCFBF1',
      sealGround: '#F8FAFC',
      sealSurface: '#EEF5F4',
      ribbonFill: '#0F766E',
    },
    dark: {
      name: 'Terminal Slate Dark',
      bg0: '#0B1120',
      bg1: '#0F172A',
      card: '#111C33',
      ink: '#F1F5F9',
      inkMuted: '#94A3B8',
      primary: '#14B8A6',
      secondary: '#38BDF8',
      grid: '#1E293B',
      border: '#334155',
      star: '#38BDF8',
      starGlow: '#14B8A6',
      badgeBg: '#0F172A',
      badgeLeftBg: '#14B8A6',
      badgeLeftInk: '#0B1120',
      accentSoft: '#134E4A',
      sealGround: '#0B1120',
      sealSurface: '#131F35',
      ribbonFill: '#0F766E',
    },
  },
  dave: {
    light: {
      name: 'Ledger Light',
      bg0: '#F8FAFC',
      bg1: '#EEF2FF',
      card: '#FFFFFF',
      ink: '#0F172A',
      inkMuted: '#475569',
      primary: '#3730A3',
      secondary: '#0284C7',
      grid: '#CBD5E1',
      border: '#CBD5E1',
      star: '#0284C7',
      starGlow: '#3730A3',
      badgeBg: '#FFFFFF',
      badgeLeftBg: '#1E293B',
      badgeLeftInk: '#F8FAFC',
      accentSoft: '#E0E7FF',
      sealGround: '#F8FAFC',
      sealSurface: '#EEF2FF',
      ribbonFill: '#3730A3',
    },
    dark: {
      name: 'Terminal Slate Dark',
      bg0: '#0B1120',
      bg1: '#111827',
      card: '#111C33',
      ink: '#F1F5F9',
      inkMuted: '#94A3B8',
      primary: '#818CF8',
      secondary: '#38BDF8',
      grid: '#1E293B',
      border: '#334155',
      star: '#38BDF8',
      starGlow: '#818CF8',
      badgeBg: '#0F172A',
      badgeLeftBg: '#818CF8',
      badgeLeftInk: '#0B1120',
      accentSoft: '#312E81',
      sealGround: '#0B1120',
      sealSurface: '#151D38',
      ribbonFill: '#4338CA',
    },
  },
};

function hexToRgb(hex) {
  const clean = hex.replace('#', '');
  const n = parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function clampByte(v) {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

// ---------------------------------------------------------------------------
// 2. Shared Geometric Primitives (Cubic Bezier Polaris ✦ + Didone Delta Δ)
// ---------------------------------------------------------------------------

function evalCubic(p0, p1, p2, p3, t) {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return [
    mt2 * mt * p0[0] + 3 * mt2 * t * p1[0] + 3 * mt * t2 * p2[0] + t2 * t * p3[0],
    mt2 * mt * p0[1] + 3 * mt2 * t * p1[1] + 3 * mt * t2 * p2[1] + t2 * t * p3[1],
  ];
}

function sampleCubicSegments(segments, stepsPerSeg = 20) {
  const pts = [];
  for (let s = 0; s < segments.length; s++) {
    const [p0, p1, p2, p3] = segments[s];
    const start = s === 0 ? 0 : 1;
    for (let i = start; i <= stepsPerSeg; i++) {
      pts.push(evalCubic(p0, p1, p2, p3, i / stepsPerSeg));
    }
  }
  return pts;
}

function buildStar4Polygon(cx, cy, rOuter, rInner) {
  const pts = [];
  for (let i = 0; i < 8; i++) {
    const ang = -Math.PI / 2 + i * (Math.PI / 4);
    const r = i % 2 === 0 ? rOuter : rInner;
    pts.push([cx + Math.cos(ang) * r, cy + Math.sin(ang) * r]);
  }
  return pts;
}

function buildRosettePolygon(cx, cy, rOuter, notches, toothDepth) {
  const pts = [];
  const total = notches * 2;
  const rInner = rOuter - toothDepth;
  for (let i = 0; i < total; i++) {
    const ang = -Math.PI / 2 + (i * 2 * Math.PI) / total;
    const r = i % 2 === 0 ? rOuter : rInner;
    pts.push([cx + Math.cos(ang) * r, cy + Math.sin(ang) * r]);
  }
  return pts;
}

/**
 * Canonical Crew 4-point Polaris North Star (`✦`) polygon centered at (cx, cy).
 */
function buildPolarisPolygon(cx, cy, boxSize) {
  const scale = boxSize / 24;
  const tx = cx - 12 * scale;
  const ty = cy - 12 * scale;
  const pt = (x, y) => [tx + x * scale, ty + y * scale];
  return sampleCubicSegments(
    [
      [pt(12, 1), pt(13.5, 8.5), pt(15.5, 10.5), pt(22.5, 12)],
      [pt(22.5, 12), pt(15.5, 13.5), pt(13.5, 15.5), pt(12, 23)],
      [pt(12, 23), pt(10.5, 15.5), pt(8.5, 13.5), pt(1.5, 12)],
      [pt(1.5, 12), pt(8.5, 10.5), pt(10.5, 8.5), pt(12, 1)],
    ],
    18
  );
}

/**
 * High-contrast Didone-inspired geometric Delta (`Δ`) outer + inner polygons on a 512x512 unit space.
 * Returns { outer, inner, leftRib, rightBar, baseRule } scaled to arbitrary target box.
 */
function buildDeltaGeometry(cx, cy, size) {
  const s = size / 512;
  const pt = (x, y) => [cx + (x - 256) * s, cy + (y - 256) * s];

  // Outer triangle (sharp architectural apex, balanced wide base)
  const outer = [pt(256, 84), pt(418, 376), pt(94, 376)];
  // Asymmetric Didone counter: thick right stem (Didot capital Delta signature), fine left stem
  const inner = [pt(246, 158), pt(348, 344), pt(142, 344)];
  // Crisp horizontal caliper/ledger accent bar across upper-mid inner counter
  return { outer, inner };
}

function polygonToSvgPath(pts) {
  if (!pts || pts.length === 0) return '';
  const parts = [`M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`];
  for (let i = 1; i < pts.length; i++) {
    parts.push(`L${pts[i][0].toFixed(1)} ${pts[i][1].toFixed(1)}`);
  }
  parts.push('Z');
  return parts.join(' ');
}

function polarisSvgPath(cx, cy, boxSize) {
  const s = boxSize / 24;
  const tx = cx - 12 * s;
  const ty = cy - 12 * s;
  const f = (x, y) => `${(tx + x * s).toFixed(1)} ${(ty + y * s).toFixed(1)}`;
  return (
    `M${f(12, 1)} ` +
    `C${f(13.5, 8.5)} ${f(15.5, 10.5)} ${f(22.5, 12)} ` +
    `C${f(15.5, 13.5)} ${f(13.5, 15.5)} ${f(12, 23)} ` +
    `C${f(10.5, 15.5)} ${f(8.5, 13.5)} ${f(1.5, 12)} ` +
    `C${f(8.5, 10.5)} ${f(10.5, 8.5)} ${f(12, 1)} Z`
  );
}

// ---------------------------------------------------------------------------
// 3. Pure-Node Anti-Aliased 2D Rasterizer + Clean Geometric Vector Font
// ---------------------------------------------------------------------------

// Minimal geometric uppercase/digit/symbol stroke font in a 5x7 cell for crisp PNG typography
const GLYPHS = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01111', '10000', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  0: ['01110', '10011', '10101', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  '·': ['00000', '00000', '01100', '01100', '00000', '00000', '00000'],
  ':': ['00000', '01100', '01100', '00000', '01100', '01100', '00000'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  '%': ['11001', '11010', '00010', '00100', '01000', '01011', '10011'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
  '=': ['00000', '00000', '11111', '00000', '11111', '00000', '00000'],
  '|': ['00100', '00100', '00100', '00100', '00100', '00100', '00100'],
  '&': ['01100', '10010', '10100', '01000', '10101', '10010', '01101'],
  '$': ['00100', '01111', '10100', '01110', '00101', '11110', '00100'],
  '<': ['00010', '00100', '01000', '10000', '01000', '00100', '00010'],
  '>': ['01000', '00100', '00010', '00001', '00010', '00100', '01000'],
  '(': ['00010', '00100', '01000', '01000', '01000', '00100', '00010'],
  ')': ['01000', '00100', '00010', '00010', '00010', '00100', '01000'],
  '[': ['01110', '01000', '01000', '01000', '01000', '01000', '01110'],
  ']': ['01110', '00010', '00010', '00010', '00010', '00010', '01110'],
  'Δ': ['00100', '00100', '01010', '01010', '10001', '10001', '11111'],
  '✦': ['00100', '00100', '01110', '11111', '01110', '00100', '00100'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

// Crisp SDF anti-aliased geometric uppercase monospace stroke glyphs normalized to [0..1] x [0..1]
const STROKE_GLYPHS = {
  A: [[0.08, 1, 0.5, 0], [0.5, 0, 0.92, 1], [0.22, 0.66, 0.78, 0.66]],
  B: [[0.14, 0, 0.14, 1], [0.14, 0, 0.66, 0], [0.66, 0, 0.86, 0.14], [0.86, 0.14, 0.86, 0.34], [0.86, 0.34, 0.66, 0.48], [0.14, 0.48, 0.7, 0.48], [0.7, 0.48, 0.88, 0.62], [0.88, 0.62, 0.88, 0.86], [0.88, 0.86, 0.7, 1], [0.14, 1, 0.7, 1]],
  C: [[0.86, 0.18, 0.68, 0], [0.68, 0, 0.32, 0], [0.32, 0, 0.14, 0.2], [0.14, 0.2, 0.14, 0.8], [0.14, 0.8, 0.32, 1], [0.32, 1, 0.68, 1], [0.68, 1, 0.86, 0.82]],
  D: [[0.14, 0, 0.14, 1], [0.14, 0, 0.58, 0], [0.58, 0, 0.86, 0.24], [0.86, 0.24, 0.86, 0.76], [0.86, 0.76, 0.58, 1], [0.14, 1, 0.58, 1]],
  E: [[0.14, 0, 0.14, 1], [0.14, 0, 0.86, 0], [0.14, 0.49, 0.74, 0.49], [0.14, 1, 0.86, 1]],
  F: [[0.14, 0, 0.14, 1], [0.14, 0, 0.86, 0], [0.14, 0.5, 0.72, 0.5]],
  G: [[0.86, 0.18, 0.68, 0], [0.68, 0, 0.32, 0], [0.32, 0, 0.14, 0.2], [0.14, 0.2, 0.14, 0.8], [0.14, 0.8, 0.32, 1], [0.32, 1, 0.7, 1], [0.7, 1, 0.86, 0.82], [0.86, 0.82, 0.86, 0.52], [0.54, 0.52, 0.86, 0.52]],
  H: [[0.14, 0, 0.14, 1], [0.86, 0, 0.86, 1], [0.14, 0.5, 0.86, 0.5]],
  I: [[0.2, 0, 0.8, 0], [0.5, 0, 0.5, 1], [0.2, 1, 0.8, 1]],
  J: [[0.78, 0, 0.78, 0.78], [0.78, 0.78, 0.58, 1], [0.58, 1, 0.28, 1], [0.28, 1, 0.14, 0.82]],
  K: [[0.14, 0, 0.14, 1], [0.86, 0, 0.18, 0.52], [0.34, 0.4, 0.86, 1]],
  L: [[0.16, 0, 0.16, 1], [0.16, 1, 0.86, 1]],
  M: [[0.08, 1, 0.08, 0], [0.08, 0, 0.5, 0.6], [0.5, 0.6, 0.92, 0], [0.92, 0, 0.92, 1]],
  N: [[0.14, 1, 0.14, 0], [0.14, 0, 0.86, 1], [0.86, 1, 0.86, 0]],
  O: [[0.3, 0, 0.7, 0], [0.7, 0, 0.86, 0.2], [0.86, 0.2, 0.86, 0.8], [0.86, 0.8, 0.7, 1], [0.7, 1, 0.3, 1], [0.3, 1, 0.14, 0.8], [0.14, 0.8, 0.14, 0.2], [0.14, 0.2, 0.3, 0]],
  P: [[0.14, 0, 0.14, 1], [0.14, 0, 0.66, 0], [0.66, 0, 0.86, 0.16], [0.86, 0.16, 0.86, 0.38], [0.86, 0.38, 0.66, 0.54], [0.14, 0.54, 0.66, 0.54]],
  Q: [[0.3, 0, 0.7, 0], [0.7, 0, 0.86, 0.2], [0.86, 0.2, 0.86, 0.78], [0.86, 0.78, 0.7, 0.98], [0.7, 0.98, 0.3, 0.98], [0.3, 0.98, 0.14, 0.78], [0.14, 0.78, 0.14, 0.2], [0.14, 0.2, 0.3, 0], [0.58, 0.72, 0.9, 1.04]],
  R: [[0.14, 0, 0.14, 1], [0.14, 0, 0.66, 0], [0.66, 0, 0.86, 0.16], [0.86, 0.16, 0.86, 0.36], [0.86, 0.36, 0.66, 0.52], [0.14, 0.52, 0.66, 0.52], [0.56, 0.52, 0.86, 1]],
  S: [[0.84, 0.16, 0.68, 0], [0.68, 0, 0.3, 0], [0.3, 0, 0.14, 0.16], [0.14, 0.16, 0.14, 0.34], [0.14, 0.34, 0.32, 0.48], [0.32, 0.48, 0.68, 0.52], [0.68, 0.52, 0.86, 0.66], [0.86, 0.66, 0.86, 0.84], [0.86, 0.84, 0.68, 1], [0.68, 1, 0.3, 1], [0.3, 1, 0.14, 0.84]],
  T: [[0.08, 0, 0.92, 0], [0.5, 0, 0.5, 1]],
  U: [[0.14, 0, 0.14, 0.78], [0.14, 0.78, 0.34, 1], [0.34, 1, 0.66, 1], [0.66, 1, 0.86, 0.78], [0.86, 0.78, 0.86, 0]],
  V: [[0.08, 0, 0.5, 1], [0.5, 1, 0.92, 0]],
  W: [[0.06, 0, 0.26, 1], [0.26, 1, 0.5, 0.34], [0.5, 0.34, 0.74, 1], [0.74, 1, 0.94, 0]],
  X: [[0.14, 0, 0.86, 1], [0.86, 0, 0.14, 1]],
  Y: [[0.1, 0, 0.5, 0.5], [0.9, 0, 0.5, 0.5], [0.5, 0.5, 0.5, 1]],
  Z: [[0.14, 0, 0.86, 0], [0.86, 0, 0.14, 1], [0.14, 1, 0.86, 1]],
  0: [[0.3, 0, 0.7, 0], [0.7, 0, 0.86, 0.2], [0.86, 0.2, 0.86, 0.8], [0.86, 0.8, 0.7, 1], [0.7, 1, 0.3, 1], [0.3, 1, 0.14, 0.8], [0.14, 0.8, 0.14, 0.2], [0.14, 0.2, 0.3, 0], [0.2, 0.8, 0.8, 0.2]],
  1: [[0.24, 0.22, 0.5, 0], [0.5, 0, 0.5, 1], [0.22, 1, 0.8, 1]],
  2: [[0.14, 0.2, 0.32, 0], [0.32, 0, 0.68, 0], [0.68, 0, 0.86, 0.18], [0.86, 0.18, 0.86, 0.38], [0.86, 0.38, 0.14, 1], [0.14, 1, 0.86, 1]],
  3: [[0.16, 0.14, 0.34, 0], [0.34, 0, 0.68, 0], [0.68, 0, 0.86, 0.16], [0.86, 0.16, 0.86, 0.36], [0.86, 0.36, 0.66, 0.48], [0.4, 0.48, 0.66, 0.48], [0.66, 0.48, 0.86, 0.62], [0.86, 0.62, 0.86, 0.84], [0.86, 0.84, 0.68, 1], [0.68, 1, 0.32, 1], [0.32, 1, 0.14, 0.86]],
  4: [[0.72, 1, 0.72, 0], [0.72, 0, 0.14, 0.66], [0.14, 0.66, 0.88, 0.66]],
  5: [[0.84, 0, 0.16, 0], [0.16, 0, 0.16, 0.46], [0.16, 0.46, 0.68, 0.46], [0.68, 0.46, 0.86, 0.62], [0.86, 0.62, 0.86, 0.84], [0.86, 0.84, 0.68, 1], [0.68, 1, 0.28, 1], [0.28, 1, 0.14, 0.86]],
  6: [[0.82, 0.14, 0.66, 0], [0.66, 0, 0.32, 0], [0.32, 0, 0.14, 0.22], [0.14, 0.22, 0.14, 0.82], [0.14, 0.82, 0.32, 1], [0.32, 1, 0.68, 1], [0.68, 1, 0.86, 0.82], [0.86, 0.82, 0.86, 0.62], [0.86, 0.62, 0.68, 0.46], [0.68, 0.46, 0.14, 0.46]],
  7: [[0.14, 0, 0.86, 0], [0.86, 0, 0.38, 1]],
  8: [[0.3, 0, 0.7, 0], [0.7, 0, 0.84, 0.16], [0.84, 0.16, 0.84, 0.34], [0.84, 0.34, 0.68, 0.48], [0.32, 0.48, 0.68, 0.48], [0.32, 0.48, 0.16, 0.34], [0.16, 0.34, 0.16, 0.16], [0.16, 0.16, 0.3, 0], [0.32, 0.48, 0.14, 0.64], [0.14, 0.64, 0.14, 0.84], [0.14, 0.84, 0.32, 1], [0.32, 1, 0.68, 1], [0.68, 1, 0.86, 0.84], [0.86, 0.84, 0.86, 0.64], [0.86, 0.64, 0.68, 0.48]],
  9: [[0.18, 0.86, 0.34, 1], [0.34, 1, 0.68, 1], [0.68, 1, 0.86, 0.78], [0.86, 0.78, 0.86, 0.18], [0.86, 0.18, 0.68, 0], [0.68, 0, 0.32, 0], [0.32, 0, 0.14, 0.18], [0.14, 0.18, 0.14, 0.38], [0.14, 0.38, 0.32, 0.54], [0.32, 0.54, 0.86, 0.54]],
  '-': [[0.18, 0.5, 0.82, 0.5]],
  '/': [[0.2, 1, 0.8, 0]],
};

class Surface {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.rgba = new Uint8Array(width * height * 4);
  }

  blendPixel(x, y, r, g, b, alpha) {
    if (alpha <= 0 || x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const idx = (y * this.width + x) * 4;
    const srcA = Math.min(1, alpha);
    const dstA = this.rgba[idx + 3] / 255;
    const outA = srcA + dstA * (1 - srcA);
    if (outA <= 1e-6) return;
    this.rgba[idx] = clampByte((r * srcA + this.rgba[idx] * dstA * (1 - srcA)) / outA);
    this.rgba[idx + 1] = clampByte((g * srcA + this.rgba[idx + 1] * dstA * (1 - srcA)) / outA);
    this.rgba[idx + 2] = clampByte((b * srcA + this.rgba[idx + 2] * dstA * (1 - srcA)) / outA);
    this.rgba[idx + 3] = clampByte(outA * 255);
  }

  fillGradientBg(hex0, hex1, rx = 0, borderHex = null, borderWidth = 0) {
    const c0 = hexToRgb(hex0);
    const c1 = hexToRgb(hex1);
    const bc = borderHex ? hexToRgb(borderHex) : null;
    const w = this.width;
    const h = this.height;
    const cx = w / 2;
    const cy = h / 2;
    const hx = w / 2 - rx;
    const hy = h / 2 - rx;

    for (let y = 0; y < h; y++) {
      const py = y + 0.5;
      for (let x = 0; x < w; x++) {
        const px = x + 0.5;
        let alpha = 1;
        let dist = -rx;
        if (rx > 0) {
          const qx = Math.abs(px - cx) - hx;
          const qy = Math.abs(py - cy) - hy;
          const outDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
          const inDist = Math.min(Math.max(qx, qy), 0);
          dist = outDist + inDist - rx;
          alpha = Math.max(0, Math.min(1, 0.5 - dist));
        }
        if (alpha <= 0) continue;

        const t = Math.max(0, Math.min(1, (px * 0.35 + py * 0.65) / (w * 0.35 + h * 0.65)));
        let r = c0[0] * (1 - t) + c1[0] * t;
        let g = c0[1] * (1 - t) + c1[1] * t;
        let b = c0[2] * (1 - t) + c1[2] * t;

        if (bc && borderWidth > 0 && dist > -borderWidth - 0.5) {
          const ba = Math.max(0, Math.min(1, dist + borderWidth + 0.5));
          r = r * (1 - ba) + bc[0] * ba;
          g = g * (1 - ba) + bc[1] * ba;
          b = b * (1 - ba) + bc[2] * ba;
        }
        this.blendPixel(x, y, r, g, b, alpha);
      }
    }
  }

  fillRoundedRect(x0, y0, rw, rh, rx, hex, opacity = 1, borderHex = null, borderWidth = 0) {
    const [r0, g0, b0] = hexToRgb(hex);
    const bc = borderHex ? hexToRgb(borderHex) : null;
    const cx = x0 + rw / 2;
    const cy = y0 + rh / 2;
    const rad = Math.min(rx, rw / 2, rh / 2);
    const hx = rw / 2 - rad;
    const hy = rh / 2 - rad;

    const minX = Math.max(0, Math.floor(x0) - 1);
    const maxX = Math.min(this.width - 1, Math.ceil(x0 + rw) + 1);
    const minY = Math.max(0, Math.floor(y0) - 1);
    const maxY = Math.min(this.height - 1, Math.ceil(y0 + rh) + 1);

    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5;
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5;
        const qx = Math.abs(px - cx) - hx;
        const qy = Math.abs(py - cy) - hy;
        const dist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - rad;
        const a = Math.max(0, Math.min(1, 0.5 - dist)) * opacity;
        if (a <= 0) continue;

        let r = r0;
        let g = g0;
        let b = b0;
        if (bc && borderWidth > 0 && dist > -borderWidth - 0.5) {
          const ba = Math.max(0, Math.min(1, dist + borderWidth + 0.5));
          r = r * (1 - ba) + bc[0] * ba;
          g = g * (1 - ba) + bc[1] * ba;
          b = b * (1 - ba) + bc[2] * ba;
        }
        this.blendPixel(x, y, r, g, b, a);
      }
    }
  }

  drawGrid(step, hex, opacity = 0.4, clipRx = 0) {
    const [r, g, b] = hexToRgb(hex);
    const w = this.width;
    const h = this.height;
    const cx = w / 2;
    const cy = h / 2;
    const hx = w / 2 - clipRx;
    const hy = h / 2 - clipRx;

    const inside = (x, y) => {
      if (clipRx <= 0) return true;
      const qx = Math.abs(x + 0.5 - cx) - hx;
      const qy = Math.abs(y + 0.5 - cy) - hy;
      const dist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - clipRx;
      return dist < -1.5;
    };

    for (let x = step; x < w; x += step) {
      for (let y = 0; y < h; y++) {
        if (inside(x, y)) this.blendPixel(x, y, r, g, b, opacity);
      }
    }
    for (let y = step; y < h; y += step) {
      for (let x = 0; x < w; x++) {
        if (inside(x, y)) this.blendPixel(x, y, r, g, b, opacity);
      }
    }
  }

  fillRadialGlow(cx, cy, radius, hex, maxAlpha = 0.25) {
    const [r, g, b] = hexToRgb(hex);
    const minX = Math.max(0, Math.floor(cx - radius));
    const maxX = Math.min(this.width - 1, Math.ceil(cx + radius));
    const minY = Math.max(0, Math.floor(cy - radius));
    const maxY = Math.min(this.height - 1, Math.ceil(cy + radius));

    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
        if (d >= radius) continue;
        const t = 1 - d / radius;
        const a = t * t * maxAlpha;
        this.blendPixel(x, y, r, g, b, a);
      }
    }
  }

  fillCircle(cx, cy, radius, hex, opacity = 1) {
    const [r, g, b] = hexToRgb(hex);
    const minX = Math.max(0, Math.floor(cx - radius - 1));
    const maxX = Math.min(this.width - 1, Math.ceil(cx + radius + 1));
    const minY = Math.max(0, Math.floor(cy - radius - 1));
    const maxY = Math.min(this.height - 1, Math.ceil(cy + radius + 1));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const dist = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) - radius;
        const a = Math.max(0, Math.min(1, 0.5 - dist)) * opacity;
        if (a > 0) this.blendPixel(x, y, r, g, b, a);
      }
    }
  }

  strokeCircle(cx, cy, radius, thickness, hex, opacity = 1, dashed = false) {
    const [r, g, b] = hexToRgb(hex);
    const half = thickness / 2;
    const outer = radius + half + 1;
    const minX = Math.max(0, Math.floor(cx - outer));
    const maxX = Math.min(this.width - 1, Math.ceil(cx + outer));
    const minY = Math.max(0, Math.floor(cy - outer));
    const maxY = Math.min(this.height - 1, Math.ceil(cy + outer));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const dx = x + 0.5 - cx;
        const dy = y + 0.5 - cy;
        const dist = Math.abs(Math.hypot(dx, dy) - radius) - half;
        const a = Math.max(0, Math.min(1, 0.5 - dist)) * opacity;
        if (a <= 0) continue;
        if (dashed) {
          const angle = Math.atan2(dy, dx) + Math.PI;
          if (Math.floor((angle / (Math.PI * 2)) * 48) % 2 === 1) continue;
        }
        this.blendPixel(x, y, r, g, b, a);
      }
    }
  }

  drawSegment(x1, y1, x2, y2, thickness, hex, opacity = 1) {
    const [r, g, b] = hexToRgb(hex);
    const half = thickness / 2;
    const minX = Math.max(0, Math.floor(Math.min(x1, x2) - half - 1));
    const maxX = Math.min(this.width - 1, Math.ceil(Math.max(x1, x2) + half + 1));
    const minY = Math.max(0, Math.floor(Math.min(y1, y2) - half - 1));
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(y1, y2) + half + 1));
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy || 1;

    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5;
      for (let x = minX; x <= maxX; x++) {
        const px = x + 0.5;
        const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
        const dist = Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy)) - half;
        const a = Math.max(0, Math.min(1, 0.5 - dist)) * opacity;
        if (a > 0) this.blendPixel(x, y, r, g, b, a);
      }
    }
  }

  fillPolygonsEvenOdd(polys, hex, opacity = 1, sub = 4) {
    const [r, g, b] = hexToRgb(hex);
    let minY = Infinity;
    let maxY = -Infinity;
    for (const poly of polys) {
      for (const [, py] of poly) {
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
    }
    const rowStart = Math.max(0, Math.floor(minY) - 1);
    const rowEnd = Math.min(this.height - 1, Math.ceil(maxY) + 1);
    const rowCov = new Float32Array(this.width);
    const xs = [];

    for (let py = rowStart; py <= rowEnd; py++) {
      rowCov.fill(0);
      for (let sy = 0; sy < sub; sy++) {
        const y = py + (sy + 0.5) / sub;
        xs.length = 0;
        for (const poly of polys) {
          const n = poly.length;
          for (let i = 0, j = n - 1; i < n; j = i++) {
            const y0 = poly[j][1];
            const y1 = poly[i][1];
            if ((y0 <= y && y1 > y) || (y1 <= y && y0 > y)) {
              const t = (y - y0) / (y1 - y0);
              xs.push(poly[j][0] + t * (poly[i][0] - poly[j][0]));
            }
          }
        }
        if (xs.length < 2) continue;
        xs.sort((a, b) => a - b);
        for (let k = 0; k + 1 < xs.length; k += 2) {
          const x0 = xs[k];
          const x1 = xs[k + 1];
          const ix0 = Math.max(0, Math.floor(x0));
          const ix1 = Math.min(this.width - 1, Math.floor(x1));
          for (let px = ix0; px <= ix1; px++) {
            const left = Math.max(px, x0);
            const right = Math.min(px + 1, x1);
            if (right > left) {
              rowCov[px] += (right - left) / sub;
            }
          }
        }
      }
      for (let px = 0; px < this.width; px++) {
        const cov = rowCov[px];
        if (cov > 0.002) {
          this.blendPixel(px, py, r, g, b, Math.min(1, cov) * opacity);
        }
      }
    }
  }

  measureText(text, scale, letterGap = 1) {
    const str = String(text || '').toUpperCase();
    if (!str.length) return 0;
    return str.length * (5 + letterGap) * scale - letterGap * scale;
  }

  drawText(text, x, y, scale, hex, opacity = 1, letterGap = 1) {
    const [r, g, b] = hexToRgb(hex);
    const str = String(text || '').toUpperCase();
    const cellW = (5 + letterGap) * scale;
    for (let i = 0; i < str.length; i++) {
      const glyph = GLYPHS[str[i]] || GLYPHS[' '];
      const gx = x + i * cellW;
      for (let row = 0; row < 7; row++) {
        const bits = glyph[row];
        for (let col = 0; col < 5; col++) {
          if (bits[col] !== '1') continue;
          const x0 = Math.round(gx + col * scale);
          const y0 = Math.round(y + row * scale);
          const x1 = Math.round(gx + (col + 1) * scale);
          const y1 = Math.round(y + (row + 1) * scale);
          for (let py = y0; py < y1; py++) {
            for (let px = x0; px < x1; px++) {
              this.blendPixel(px, py, r, g, b, opacity);
            }
          }
        }
      }
    }
  }

  measureStrokeText(text, fontSize, opts = {}) {
    const str = String(text || '').toUpperCase();
    if (!str.length) return 0;
    const charW = fontSize * (opts.aspect !== undefined ? opts.aspect : 0.62);
    const tracking = fontSize * (opts.letterSpacing !== undefined ? opts.letterSpacing : 0.22);
    const advanceOf = (ch) => {
      if (ch === ' ') return charW * 0.55;
      if (ch === 'I' || ch === '1') return charW * 0.58;
      if (ch === '·' || ch === '.' || ch === ':') return charW * 0.45;
      if (ch === 'M' || ch === 'W') return charW * 1.08;
      return charW;
    };
    let totalW = 0;
    for (let i = 0; i < str.length; i++) {
      totalW += advanceOf(str[i]);
      if (i < str.length - 1) totalW += tracking;
    }
    return totalW;
  }

  drawStrokeText(text, x, y, fontSize, strokeWidth, hex, opts = {}) {
    const str = String(text || '').toUpperCase();
    const charW = fontSize * (opts.aspect !== undefined ? opts.aspect : 0.62);
    const tracking = fontSize * (opts.letterSpacing !== undefined ? opts.letterSpacing : 0.22);
    const opacity = opts.opacity !== undefined ? opts.opacity : 1;
    const advanceOf = (ch) => {
      if (ch === ' ') return charW * 0.55;
      if (ch === 'I' || ch === '1') return charW * 0.58;
      if (ch === '·' || ch === '.' || ch === ':') return charW * 0.45;
      if (ch === 'M' || ch === 'W') return charW * 1.08;
      return charW;
    };
    const totalW = this.measureStrokeText(str, fontSize, opts);
    let cursorX = x;
    if (opts.align === 'center') cursorX = x - totalW / 2;
    else if (opts.align === 'right') cursorX = x - totalW;

    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      const adv = advanceOf(ch);
      if (ch === '·') {
        this.fillCircle(cursorX + adv * 0.5, y + fontSize * 0.5, Math.max(1.5, strokeWidth * 0.65), hex, opacity);
      } else if (ch === '.') {
        this.fillCircle(cursorX + adv * 0.5, y + fontSize * 0.92, Math.max(1.5, strokeWidth * 0.65), hex, opacity);
      } else if (ch === ':') {
        this.fillCircle(cursorX + adv * 0.5, y + fontSize * 0.34, Math.max(1.4, strokeWidth * 0.6), hex, opacity);
        this.fillCircle(cursorX + adv * 0.5, y + fontSize * 0.78, Math.max(1.4, strokeWidth * 0.6), hex, opacity);
      } else {
        const segs = STROKE_GLYPHS[ch];
        if (segs) {
          for (const [x1, y1, x2, y2] of segs) {
            this.drawSegment(
              cursorX + x1 * adv,
              y + y1 * fontSize,
              cursorX + x2 * adv,
              y + y2 * fontSize,
              strokeWidth,
              hex,
              opacity
            );
          }
        }
      }
      cursorX += adv + tracking;
    }
    return totalW;
  }

  blitRgba(srcRgba, srcW, srcH, dstX, dstY, clipCircle = null) {
    const x0 = Math.round(dstX);
    const y0 = Math.round(dstY);
    for (let sy = 0; sy < srcH; sy++) {
      const py = y0 + sy;
      if (py < 0 || py >= this.height) continue;
      for (let sx = 0; sx < srcW; sx++) {
        const px = x0 + sx;
        if (px < 0 || px >= this.width) continue;
        const off = (sy * srcW + sx) * 4;
        let alpha = srcRgba[off + 3] / 255;
        if (alpha <= 0) continue;
        if (clipCircle) {
          const dist = Math.hypot(px + 0.5 - clipCircle.cx, py + 0.5 - clipCircle.cy) - clipCircle.r;
          const mask = Math.max(0, Math.min(1, 0.5 - dist));
          if (mask <= 0) continue;
          alpha *= mask;
        }
        this.blendPixel(px, py, srcRgba[off], srcRgba[off + 1], srcRgba[off + 2], alpha);
      }
    }
  }
}

function resizeRgba(src, srcW, srcH, dstW, dstH) {
  if (srcW === dstW && srcH === dstH) return src;
  const dst = new Uint8Array(dstW * dstH * 4);
  const ratioX = srcW / dstW;
  const ratioY = srcH / dstH;

  for (let dy = 0; dy < dstH; dy++) {
    const sy0 = dy * ratioY;
    const sy1 = (dy + 1) * ratioY;
    const iy0 = Math.floor(sy0);
    const iy1 = Math.min(srcH, Math.ceil(sy1));
    for (let dx = 0; dx < dstW; dx++) {
      const sx0 = dx * ratioX;
      const sx1 = (dx + 1) * ratioX;
      const ix0 = Math.floor(sx0);
      const ix1 = Math.min(srcW, Math.ceil(sx1));

      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;
      let wSum = 0;

      for (let sy = iy0; sy < iy1; sy++) {
        const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
        for (let sx = ix0; sx < ix1; sx++) {
          const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
          const w = wx * wy;
          const off = (sy * srcW + sx) * 4;
          const a = src[off + 3] / 255;
          rSum += src[off] * a * w;
          gSum += src[off + 1] * a * w;
          bSum += src[off + 2] * a * w;
          aSum += a * w;
          wSum += w;
        }
      }

      const out = (dy * dstW + dx) * 4;
      const finalA = wSum > 0 ? aSum / wSum : 0;
      if (aSum > 1e-6) {
        dst[out] = clampByte(rSum / aSum);
        dst[out + 1] = clampByte(gSum / aSum);
        dst[out + 2] = clampByte(bSum / aSum);
      }
      dst[out + 3] = clampByte(finalA * 255);
    }
  }
  return dst;
}

function downsampleRgba(src, srcSize, dstSize) {
  return resizeRgba(src, srcSize, srcSize, dstSize, dstSize);
}

function lanczosKernel(x, a = 3) {
  const ax = Math.abs(x);
  if (ax < 1e-8) return 1;
  if (ax >= a) return 0;
  const pix = Math.PI * ax;
  return (a * Math.sin(pix) * Math.sin(pix / a)) / (pix * pix);
}

/**
 * Separable 2-pass premultiplied-alpha Lanczos-3 resampler for crisp 2x supersampled downsampling.
 */
function downsampleLanczos(src, srcW, srcH, dstW, dstH, a = 3) {
  if (srcW === dstW && srcH === dstH) return new Uint8Array(src);

  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  const supportX = a * Math.max(1, scaleX);
  const supportY = a * Math.max(1, scaleY);
  const invFilterX = scaleX > 1 ? 1 / scaleX : 1;
  const invFilterY = scaleY > 1 ? 1 / scaleY : 1;

  // Horizontal pass into premultiplied float RGBA buffer (dstW x srcH)
  const tmp = new Float32Array(dstW * srcH * 4);
  for (let dx = 0; dx < dstW; dx++) {
    const center = (dx + 0.5) * scaleX - 0.5;
    const left = Math.max(0, Math.floor(center - supportX));
    const right = Math.min(srcW - 1, Math.ceil(center + supportX));
    const count = right - left + 1;
    const weights = new Float64Array(count);
    let wSum = 0;
    for (let i = 0; i < count; i++) {
      const w = lanczosKernel((left + i - center) * invFilterX, a);
      weights[i] = w;
      wSum += w;
    }
    const invW = wSum !== 0 ? 1 / wSum : 1;

    for (let sy = 0; sy < srcH; sy++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let al = 0;
      const rowBase = sy * srcW;
      for (let i = 0; i < count; i++) {
        const w = weights[i] * invW;
        const si = (rowBase + left + i) * 4;
        const sa = src[si + 3] / 255;
        r += src[si] * sa * w;
        g += src[si + 1] * sa * w;
        b += src[si + 2] * sa * w;
        al += sa * w;
      }
      const di = (sy * dstW + dx) * 4;
      tmp[di] = r;
      tmp[di + 1] = g;
      tmp[di + 2] = b;
      tmp[di + 3] = al;
    }
  }

  // Vertical pass into final Uint8Array RGBA buffer (dstW x dstH)
  const dst = new Uint8Array(dstW * dstH * 4);
  for (let dy = 0; dy < dstH; dy++) {
    const center = (dy + 0.5) * scaleY - 0.5;
    const top = Math.max(0, Math.floor(center - supportY));
    const bottom = Math.min(srcH - 1, Math.ceil(center + supportY));
    const count = bottom - top + 1;
    const weights = new Float64Array(count);
    let wSum = 0;
    for (let i = 0; i < count; i++) {
      const w = lanczosKernel((top + i - center) * invFilterY, a);
      weights[i] = w;
      wSum += w;
    }
    const invW = wSum !== 0 ? 1 / wSum : 1;

    for (let dx = 0; dx < dstW; dx++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let al = 0;
      for (let i = 0; i < count; i++) {
        const w = weights[i] * invW;
        const si = ((top + i) * dstW + dx) * 4;
        r += tmp[si] * w;
        g += tmp[si + 1] * w;
        b += tmp[si + 2] * w;
        al += tmp[si + 3] * w;
      }
      const outA = Math.max(0, Math.min(1, al));
      const di = (dy * dstW + dx) * 4;
      if (outA > 1e-4) {
        dst[di] = clampByte(r / outA);
        dst[di + 1] = clampByte(g / outA);
        dst[di + 2] = clampByte(b / outA);
        dst[di + 3] = clampByte(outA * 255);
      }
    }
  }

  return dst;
}

function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) {
    throw new Error('decodePng requires a valid PNG Buffer');
  }
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== sig[i]) {
      throw new Error('decodePng: invalid PNG signature');
    }
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];
  let pos = 8;

  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`decodePng: truncated chunk ${type}`);
    }
    const data = buf.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0) {
    throw new Error(`decodePng: unsupported PNG format (${width}x${height}, depth=${bitDepth}, interlace=${interlace})`);
  }

  const bppByType = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const bpp = bppByType[colorType];
  if (!bpp) {
    throw new Error(`decodePng: unsupported PNG colorType=${colorType}`);
  }

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const expectedLen = height * (stride + 1);
  if (raw.length < expectedLen) {
    throw new Error(`decodePng: decompressed length ${raw.length} < expected ${expectedLen}`);
  }

  const unfiltered = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcOff = y * (stride + 1) + 1;
    const dstOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? unfiltered[dstOff + x - bpp] : 0;
      const b = y > 0 ? unfiltered[dstOff - stride + x] : 0;
      const c = x >= bpp && y > 0 ? unfiltered[dstOff - stride + x - bpp] : 0;
      let val = raw[srcOff + x];
      if (filter === 1) {
        val = (val + a) & 0xff;
      } else if (filter === 2) {
        val = (val + b) & 0xff;
      } else if (filter === 3) {
        val = (val + ((a + b) >> 1)) & 0xff;
      } else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = (val + pr) & 0xff;
      } else if (filter !== 0) {
        throw new Error(`decodePng: unsupported PNG filter type ${filter}`);
      }
      unfiltered[dstOff + x] = val;
    }
  }

  if (colorType === 6) {
    return { width, height, rgba: unfiltered };
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const dst = i * 4;
    if (colorType === 2) {
      rgba[dst] = unfiltered[i * 3];
      rgba[dst + 1] = unfiltered[i * 3 + 1];
      rgba[dst + 2] = unfiltered[i * 3 + 2];
      rgba[dst + 3] = 255;
    } else if (colorType === 4) {
      const g = unfiltered[i * 2];
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = unfiltered[i * 2 + 1];
    } else {
      const g = unfiltered[i];
      rgba[dst] = g;
      rgba[dst + 1] = g;
      rgba[dst + 2] = g;
      rgba[dst + 3] = 255;
    }
  }
  return { width, height, rgba };
}

function cropOpaqueBbox(img, alphaThreshold = 16) {
  const { width, height, rgba } = img;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (rgba[(y * width + x) * 4 + 3] > alphaThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) {
    return img;
  }

  const cw = maxX - minX + 1;
  const ch = maxY - minY + 1;
  const out = new Uint8Array(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const srcStart = ((minY + y) * width + minX) * 4;
    out.set(rgba.subarray(srcStart, srcStart + cw * 4), y * cw * 4);
  }
  return { width: cw, height: ch, rgba: out };
}

function knockOutUniformCornerBg(img, tolerance = 24) {
  const { width, height, rgba } = img;
  const out = new Uint8Array(rgba);
  const bgR = out[0];
  const bgG = out[1];
  const bgB = out[2];
  const bgA = out[3];
  if (bgA === 0) return { width, height, rgba: out };

  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;
  const enqueue = (x, y) => {
    const idx = y * width + x;
    if (visited[idx]) return;
    const o = idx * 4;
    if (
      Math.abs(out[o] - bgR) <= tolerance &&
      Math.abs(out[o + 1] - bgG) <= tolerance &&
      Math.abs(out[o + 2] - bgB) <= tolerance
    ) {
      visited[idx] = 1;
      queue[tail++] = idx;
    }
  };

  for (let x = 0; x < width; x++) {
    enqueue(x, 0);
    enqueue(x, height - 1);
  }
  for (let y = 0; y < height; y++) {
    enqueue(0, y);
    enqueue(width - 1, y);
  }

  while (head < tail) {
    const idx = queue[head++];
    out[idx * 4 + 3] = 0;
    const x = idx % width;
    const y = (idx - x) / width;
    if (x > 0) enqueue(x - 1, y);
    if (x + 1 < width) enqueue(x + 1, y);
    if (y > 0) enqueue(x, y - 1);
    if (y + 1 < height) enqueue(x, y + 1);
  }
  return { width, height, rgba: out };
}

function loadPersonaPortrait(persona) {
  const candidates = [
    path.join(ROOT, 'assets', `${persona}-sticker.png`),
    path.join(ROOT, 'assets', `${persona}.png`),
  ];
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue;
    const decoded = decodePng(fs.readFileSync(filePath));
    const hasTransparentCorners =
      decoded.rgba[3] === 0 && decoded.rgba[(decoded.width - 1) * 4 + 3] === 0;
    const cutout = hasTransparentCorners ? decoded : knockOutUniformCornerBg(decoded);
    return cropOpaqueBbox(cutout);
  }
  return null;
}

// ---------------------------------------------------------------------------
// 4. Standards-Compliant Binary Encoders (PNG, Multi-Res ICO, macOS ICNS)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const dstRow = y * (stride + 1);
    const srcRow = y * stride;
    raw[dstRow] = 1; // Sub filter
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? rgba[srcRow + x - 4] : 0;
      raw[dstRow + 1 + x] = (rgba[srcRow + x] - left) & 0xff;
    }
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeIcoDib(size, rgba) {
  const headerSize = 40;
  const xorSize = size * size * 4;
  const andRowStride = Math.ceil(size / 32) * 4;
  const andSize = andRowStride * size;
  const buf = Buffer.alloc(headerSize + xorSize + andSize);

  buf.writeUInt32LE(headerSize, 0);
  buf.writeInt32LE(size, 4);
  buf.writeInt32LE(size * 2, 8);
  buf.writeUInt16LE(1, 12);
  buf.writeUInt16LE(32, 14);
  buf.writeUInt32LE(0, 16);
  buf.writeUInt32LE(xorSize + andSize, 20);

  let pos = headerSize;
  for (let y = size - 1; y >= 0; y--) {
    for (let x = 0; x < size; x++) {
      const src = (y * size + x) * 4;
      buf[pos++] = rgba[src + 2];
      buf[pos++] = rgba[src + 1];
      buf[pos++] = rgba[src];
      buf[pos++] = rgba[src + 3];
    }
  }

  const andBase = headerSize + xorSize;
  for (let y = size - 1; y >= 0; y--) {
    const maskRow = andBase + (size - 1 - y) * andRowStride;
    for (let x = 0; x < size; x++) {
      if (rgba[(y * size + x) * 4 + 3] < 128) {
        buf[maskRow + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }
  return buf;
}

function encodeIco(frames) {
  const count = frames.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);

  const dirEntries = [];
  const payloads = [];
  let offset = 6 + count * 16;

  for (const frame of frames) {
    const payload = frame.size >= 256 ? frame.png : encodeIcoDib(frame.size, frame.rgba);
    const entry = Buffer.alloc(16);
    entry[0] = frame.size >= 256 ? 0 : frame.size;
    entry[1] = frame.size >= 256 ? 0 : frame.size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(payload.length, 8);
    entry.writeUInt32LE(offset, 12);

    dirEntries.push(entry);
    payloads.push(payload);
    offset += payload.length;
  }
  return Buffer.concat([header, ...dirEntries, ...payloads]);
}

function encodeIcns(pngBySize) {
  if (!pngBySize || typeof pngBySize.get !== 'function') {
    throw new Error('encodeIcns requires a Map of icon size -> PNG Buffer');
  }
  const chunkSpec = [
    ['icp4', 16],
    ['icp5', 32],
    ['icp6', 64],
    ['ic07', 128],
    ['ic08', 256],
    ['ic09', 512],
    ['ic10', 1024],
    ['ic11', 32],
    ['ic12', 64],
    ['ic13', 256],
    ['ic14', 512],
  ];

  const chunks = chunkSpec.map(([osType, sz]) => {
    const png = pngBySize.get(sz);
    if (!Buffer.isBuffer(png) || png.length === 0) {
      throw new Error(`encodeIcns missing required PNG buffer for size ${sz} (${osType})`);
    }
    const hdr = Buffer.alloc(8);
    hdr.write(osType, 0, 4, 'ascii');
    hdr.writeUInt32BE(8 + png.length, 4);
    return Buffer.concat([hdr, png]);
  });

  const bodyLen = chunks.reduce((acc, c) => acc + c.length, 0);
  const fileHdr = Buffer.alloc(8);
  fileHdr.write('icns', 0, 4, 'ascii');
  fileHdr.writeUInt32BE(8 + bodyLen, 4);
  return Buffer.concat([fileHdr, ...chunks]);
}

// ---------------------------------------------------------------------------
// 5. Artwork Renderers (Emblems/Logos, Heroes, Badges, Verification Seals)
// ---------------------------------------------------------------------------

function drawPersonaMotif(surf, persona, scheme, cx, cy, boxSize) {
  const pal = PALETTES[persona][scheme];
  const s = boxSize / 512;

  // Soft analytical aura behind apex/star
  surf.fillRadialGlow(cx + 124 * s, cy - 118 * s, 115 * s, pal.starGlow, scheme === 'dark' ? 0.34 : 0.18);

  // Geometric Didone Delta (Δ)
  const delta = buildDeltaGeometry(cx, cy - 10 * s, boxSize * 0.88);
  surf.fillPolygonsEvenOdd([delta.outer, delta.inner], pal.primary, 1, boxSize >= 512 ? 4 : 3);

  // Inner analytical ledger hairline accent on left counter leg
  surf.drawSegment(
    cx - 56 * s,
    cy + 36 * s,
    cx + 42 * s,
    cy + 36 * s,
    Math.max(2, 4 * s),
    pal.secondary,
    0.85
  );

  // Distinct alter-ego signature motif along lower precision rail
  if (persona === 'dana') {
    // Delta Dana: 95% Confidence-Interval Caliper [───●───]
    const barY = cy + 148 * s;
    const xL = cx - 140 * s;
    const xR = cx + 140 * s;
    const estX = cx + 22 * s;
    surf.drawSegment(xL, barY, xR, barY, Math.max(2, 7 * s), pal.ink, 0.88);
    surf.drawSegment(xL, barY - 22 * s, xL, barY + 22 * s, Math.max(2, 7 * s), pal.primary, 1);
    surf.drawSegment(xR, barY - 22 * s, xR, barY + 22 * s, Math.max(2, 7 * s), pal.secondary, 1);
    // Highlighted CI interior span
    surf.drawSegment(xL + 22 * s, barY, xR - 18 * s, barY, Math.max(2, 11 * s), pal.secondary, 0.92);
    // Point estimate node
    surf.fillCircle(estX, barY, 17 * s, pal.primary, 1);
    surf.fillCircle(estX, barY, 7 * s, pal.card, 1);
  } else {
    // Delta Dave: Dual-Arm SRM 50/50 Balance Bar on centered fulcrum
    const barY = cy + 144 * s;
    const xL = cx - 144 * s;
    const xR = cx + 144 * s;
    surf.drawSegment(xL, barY, xR, barY, Math.max(2, 8 * s), pal.ink, 0.9);
    // Control (left) & Treatment (right) twin proportion pans
    surf.fillRoundedRect(xL - 8 * s, barY - 26 * s, 72 * s, 18 * s, 6 * s, pal.primary, 1);
    surf.fillRoundedRect(xR - 64 * s, barY - 26 * s, 72 * s, 18 * s, 6 * s, pal.secondary, 1);
    // Centered balance fulcrum triangle
    const fulcrum = [
      [cx, barY + 4 * s],
      [cx + 22 * s, barY + 34 * s],
      [cx - 22 * s, barY + 34 * s],
    ];
    surf.fillPolygonsEvenOdd([fulcrum], pal.primary, 1, 3);
  }

  // Canonical Didot Crew✦ Polaris 4-Point North Star at upper-right
  const starPoly = buildPolarisPolygon(cx + 128 * s, cy - 122 * s, 118 * s);
  surf.fillPolygonsEvenOdd([starPoly], pal.star, 1, boxSize >= 512 ? 4 : 3);
}

function renderEmblemPng(size, persona, scheme, isAppIcon = false) {
  const pal = PALETTES[persona][scheme];
  const surf = new Surface(size, size);
  const rx = Math.round(size * (isAppIcon ? 0.22 : 0.18));
  const bw = Math.max(2, Math.round(size * 0.012));

  surf.fillGradientBg(pal.bg0, pal.bg1, rx, pal.border, bw);
  surf.drawGrid(Math.max(16, Math.round(size / 8)), pal.grid, scheme === 'dark' ? 0.42 : 0.55, rx);

  // Subtle corner ledger registration ticks
  if (size >= 180) {
    const pad = Math.round(size * 0.085);
    const tick = Math.round(size * 0.035);
    const t = Math.max(1.5, size * 0.005);
    surf.drawSegment(pad, pad, pad + tick, pad, t, pal.inkMuted, 0.55);
    surf.drawSegment(pad, pad, pad, pad + tick, t, pal.inkMuted, 0.55);
    surf.drawSegment(size - pad, size - pad, size - pad - tick, size - pad, t, pal.inkMuted, 0.55);
    surf.drawSegment(size - pad, size - pad, size - pad, size - pad - tick, t, pal.inkMuted, 0.55);
  }

  drawPersonaMotif(surf, persona, scheme, size / 2, size / 2, size * 0.84);
  return surf;
}

function renderHeroPng(scheme) {
  const width = 1200;
  const height = 420;
  const palDana = PALETTES.dana[scheme];
  const palDave = PALETTES.dave[scheme];
  const surf = new Surface(width, height);

  surf.fillGradientBg(palDana.bg0, palDana.bg1, 28, palDana.border, 3);
  surf.drawGrid(40, palDana.grid, scheme === 'dark' ? 0.42 : 0.52, 28);

  // Top editorial accent rule (Dual Adaptive teal -> cerulean -> indigo)
  surf.fillRoundedRect(36, 26, 560, 6, 3, palDana.primary, 0.95);
  surf.fillRoundedRect(604, 26, 560, 6, 3, palDave.primary, 0.95);

  // Left emblem card: Delta Dana
  surf.fillRoundedRect(46, 62, 250, 296, 22, palDana.card, 0.94, palDana.border, 2);
  drawPersonaMotif(surf, 'dana', scheme, 171, 186, 200);
  const danaLbl = 'DELTA DANA';
  const danaW = surf.measureText(danaLbl, 2.4, 1.4);
  surf.drawText(danaLbl, 171 - danaW / 2, 314, 2.4, palDana.ink, 0.92, 1.4);

  // Right emblem card: Delta Dave
  surf.fillRoundedRect(904, 62, 250, 296, 22, palDave.card, 0.94, palDave.border, 2);
  drawPersonaMotif(surf, 'dave', scheme, 1029, 186, 200);
  const daveLbl = 'DELTA DAVE';
  const daveW = surf.measureText(daveLbl, 2.4, 1.4);
  surf.drawText(daveLbl, 1029 - daveW / 2, 314, 2.4, palDave.ink, 0.92, 1.4);

  // Center editorial wordmark & 3 Gates pill stack
  const cx = width / 2;
  const tag = 'CREW UNIVERSE · GROWTH SQUAD';
  surf.drawText(tag, cx - surf.measureText(tag, 2.2, 1.4) / 2, 74, 2.2, palDana.secondary, 0.95, 1.4);

  const title = 'MEASUREUP';
  surf.drawText(title, cx - surf.measureText(title, 7.6, 1.5) / 2, 114, 7.6, palDana.ink, 1, 1.5);
  // Polaris star accent beside title
  surf.fillPolygonsEvenOdd([buildPolarisPolygon(cx + 258, 134, 42)], palDana.star, 1, 3);

  const sub = 'DATA · ANALYTICS · UNIT ECONOMICS';
  surf.drawText(sub, cx - surf.measureText(sub, 2.6, 1.4) / 2, 192, 2.6, palDana.inkMuted, 0.95, 1.4);

  // Precision rule divider
  surf.drawSegment(340, 232, 860, 232, 2, palDana.border, 0.9);

  // 3 Non-Negotiable Gates cards
  const gates = [
    { label: 'INSTRUMENTED-CLEAN', color: palDana.primary },
    { label: 'STATISTICALLY-HONEST', color: palDana.secondary },
    { label: 'MARGIN-POSITIVE', color: palDave.primary },
  ];
  gates.forEach((g, idx) => {
    const py = 250 + idx * 38;
    surf.fillRoundedRect(360, py, 480, 28, 14, palDana.card, 0.92, g.color, 2);
    surf.fillCircle(380, py + 14, 5, g.color, 1);
    const tw = surf.measureText(g.label, 2.0, 1.3);
    surf.drawText(g.label, cx - tw / 2 + 8, py + 7, 2.0, palDana.ink, 0.95, 1.3);
  });

  // Footer metric signature
  const foot = 'SRM P>=0.01 · 95% CI · VV/$ · CREW-BENCH · INV-DC-03';
  surf.drawText(foot, cx - surf.measureText(foot, 1.8, 1.2) / 2, 378, 1.8, palDana.inkMuted, 0.88, 1.2);

  return surf;
}

function renderBadgePng(persona, scheme, portrait = null) {
  const width = 912;
  const height = 56;
  const pal = PALETTES[persona][scheme];
  const surf = new Surface(width, height);

  // Outer pill container
  surf.fillRoundedRect(0, 0, width, height, 12, pal.badgeBg, 1, pal.border, 2);
  // Left brand compartment
  surf.fillRoundedRect(2, 2, 266, height - 4, 10, pal.badgeLeftBg, 1);

  if (portrait) {
    // Composite refreshed persona portrait (die-cut bust) inside left brand compartment
    const targetH = 48;
    const targetW = Math.max(1, Math.round((portrait.width / portrait.height) * targetH));
    const scaled = resizeRgba(portrait.rgba, portrait.width, portrait.height, targetW, targetH);
    const px = 12 + Math.round((38 - targetW) / 2);
    const py = Math.round((height - targetH) / 2);
    surf.blitRgba(scaled, targetW, targetH, px, py);
    // Crisp accent verification dot at portrait shoulder
    surf.fillCircle(px + targetW - 2, 43, 5.5, pal.badgeLeftBg, 1);
    surf.fillCircle(px + targetW - 2, 43, 4.0, pal.secondary, 1);
  } else {
    // Fallback mini Delta + Polaris mark inside left segment
    const delta = buildDeltaGeometry(30, 29, 40);
    surf.fillPolygonsEvenOdd([delta.outer, delta.inner], pal.badgeLeftInk, 1, 3);
    surf.fillPolygonsEvenOdd([buildPolarisPolygon(49, 17, 16)], pal.secondary, 1, 3);
  }

  const leftText = persona === 'dana' ? 'MEASUREUP · DANA' : 'MEASUREUP · DAVE';
  const leftScale = 1.8;
  const leftW = surf.measureText(leftText, leftScale, 1.0);
  const leftX = 62 + Math.max(2, (198 - leftW) / 2);
  surf.drawText(leftText, leftX, 22, leftScale, pal.badgeLeftInk, 1, 1.0);

  // Right 3-Gate specification text (generous padding before right status dot)
  const rightText = 'INSTRUMENTED-CLEAN · STATISTICALLY-HONEST · MARGIN-POSITIVE';
  const rightScale = 1.55;
  const rw = surf.measureText(rightText, rightScale, 0.95);
  const rightAreaStart = 278;
  const rightAreaWidth = width - rightAreaStart - 36;
  const rx = rightAreaStart + Math.max(4, (rightAreaWidth - rw) / 2);
  surf.drawText(rightText, rx, 23, rightScale, pal.ink, 0.95, 0.95);

  // Right status dot
  surf.fillCircle(width - 20, height / 2, 5, pal.primary, 1);

  return surf;
}

/**
 * Canonical 512x512 Serrated Tax-Stamp Verification Seal renderer
 * (2x supersampled at 1024x1024 -> Lanczos-3 downsample to 512x512, transparent outer canvas).
 */
function renderSealPng(persona, scheme, portrait = null) {
  const S = 2;
  const W = 512 * S;
  const H = 512 * S;
  const cx = 256 * S;
  const cy = 256 * S;
  const pal = PALETTES[persona][scheme];
  const surf = new Surface(W, H); // transparent outer canvas: rgba(0, 0, 0, 0)

  // 1. Outer 36-tooth serrated tax-stamp rosette (rOuter=238, rInner=222, toothDepth=16)
  const rosette = buildRosettePolygon(cx, cy, 238 * S, 36, 16 * S);
  surf.fillPolygonsEvenOdd([rosette], pal.primary, 1, 4);

  // 2. Verification ring band (ground r=210, outer secondary ring r=203 w=5, inner hairline r=182 w=2.5)
  surf.fillCircle(cx, cy, 210 * S, pal.sealGround, 1);
  surf.strokeCircle(cx, cy, 203 * S, 5 * S, pal.secondary, 1);
  surf.strokeCircle(cx, cy, 182 * S, 2.5 * S, pal.primary, 1);

  // 3. 6 perimeter 4-point stars along open left/right ring arcs (2, 3, 4, 8, 9, 10 o'clock — zero pill clipping)
  for (const i of [0, 1, 5, 6, 7, 11]) {
    const ang = (i * 2 * Math.PI) / 12;
    const sx = cx + Math.cos(ang) * (192.5 * S);
    const sy = cy + Math.sin(ang) * (192.5 * S);
    const starCol = i === 0 || i === 6 ? pal.secondary : pal.primary;
    surf.fillPolygonsEvenOdd([buildStar4Polygon(sx, sy, 8.0 * S, 2.8 * S)], starCol, 1, 4);
  }

  // 4. Centerpiece circular portrait medallion (r=156, filled with theme surface)
  const rMed = 156 * S;
  surf.fillCircle(cx, cy, rMed, pal.sealSurface, 1);

  if (portrait) {
    // Clip canonical monochrome comic-ink die-cut sticker portrait to r=150 and alpha-composite over surface
    const rClip = 150 * S;
    const targetH = Math.round(268 * S);
    const targetW = Math.max(1, Math.round((portrait.width / portrait.height) * targetH));
    const scaled = downsampleLanczos(portrait.rgba, portrait.width, portrait.height, targetW, targetH);
    const px = Math.round(cx - targetW / 2);
    const py = Math.round(cy - targetH / 2 + 6 * S);
    surf.blitRgba(scaled, targetW, targetH, px, py, { cx, cy, r: rClip });
  } else {
    drawPersonaMotif(surf, persona, scheme, cx, cy + 4 * S, 240 * S);
  }

  // Crisp 4.5px primary-accent outer rim + subtle 1.5px inner hairline
  surf.strokeCircle(cx, cy, rMed, 4.5 * S, pal.primary, 1);
  surf.strokeCircle(cx, cy, 149 * S, 1.5 * S, pal.ink, scheme === 'dark' ? 0.22 : 0.24);

  // 5. Top Identity Pill: x=103..409 (w=306, h=40, rx=20), y=54..94
  const topW = 306 * S;
  const topH = 40 * S;
  const topX = 103 * S;
  const topY = 54 * S;
  surf.fillRoundedRect(topX, topY, topW, topH, 20 * S, pal.sealGround, 1, pal.primary, 3 * S);
  const topLabel = persona === 'dana' ? 'MEASUREUP · DELTA DANA' : 'MEASUREUP · DELTA DAVE';
  const topFont = 13.5 * S;
  surf.drawStrokeText(topLabel, cx, topY + (topH - topFont) / 2, topFont, 2.05 * S, pal.ink, {
    align: 'center',
    aspect: 0.62,
    letterSpacing: 0.20,
  });

  // 6. Bottom Verification Ribbon Pill: x=100..412 (w=312, h=44, rx=22), y=406..450
  const botW = 312 * S;
  const botH = 44 * S;
  const botX = 100 * S;
  const botY = 406 * S;
  surf.fillRoundedRect(botX, botY, botW, botH, 22 * S, pal.ribbonFill, 1, pal.sealGround, 3.5 * S);

  const botLabel = '3-GATE VERIFIED';
  const botFont = 15 * S;
  const botOpts = { aspect: 0.62, letterSpacing: 0.22 };
  const labelW = surf.measureStrokeText(botLabel, botFont, botOpts);
  const checkW = 14 * S;
  const starW = 14 * S;
  const gap = 11 * S;
  const totalW = checkW + gap + labelW + gap + starW;
  const startX = cx - totalW / 2;
  const midY = botY + botH / 2;

  // Geometric vector checkmark (left) in #FFFFFF
  const ckX = startX;
  surf.drawSegment(ckX, midY + 1 * S, ckX + 4.5 * S, midY + 5.5 * S, 2.8 * S, '#FFFFFF', 1);
  surf.drawSegment(ckX + 4.5 * S, midY + 5.5 * S, ckX + 13 * S, midY - 5.5 * S, 2.8 * S, '#FFFFFF', 1);

  // Centered bold uppercase monospace verification label in #FFFFFF
  const textX = startX + checkW + gap;
  surf.drawStrokeText(botLabel, textX, midY - botFont / 2, botFont, 2.35 * S, '#FFFFFF', botOpts);

  // Geometric vector 4-point star (right) in #FFFFFF
  const starCx = textX + labelW + gap + starW / 2;
  surf.fillPolygonsEvenOdd([buildStar4Polygon(starCx, midY, 7.2 * S, 2.5 * S)], '#FFFFFF', 1, 4);

  // 2x supersampled 1024x1024 -> Lanczos-3 downsample to 512x512
  const out = new Surface(512, 512);
  out.rgba = downsampleLanczos(surf.rgba, W, H, 512, 512);
  return out;
}

// ---------------------------------------------------------------------------
// 6. XML Escaping, Strict SVG XML Validator & Clean Vector SVG Generators
//    (Starts directly with `<svg`, 0 scripts, 0 external fetches)
// ---------------------------------------------------------------------------

const FONT_FAMILIES = {
  mono: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'DejaVu Sans Mono', 'Courier New', monospace",
  serif: "Didot, 'Bodoni MT', Georgia, 'Liberation Serif', 'DejaVu Serif', serif",
  sans: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Liberation Sans', 'DejaVu Sans', Helvetica, Arial, sans-serif",
};

const VALID_XML_ENTITY_RE = /^&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/;
const XML_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
const ILLEGAL_XML_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F]/;

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function validateXmlEntities(text, context, label) {
  let idx = text.indexOf('&');
  while (idx !== -1) {
    const match = VALID_XML_ENTITY_RE.exec(text.slice(idx));
    if (!match) {
      throw new Error(`Invalid XML in ${label}: unescaped '&' in ${context}`);
    }
    if (match[0].startsWith('&#')) {
      const codePoint = match[0].startsWith('&#x')
        ? parseInt(match[0].slice(3, -1), 16)
        : parseInt(match[0].slice(2, -1), 10);
      if (
        !Number.isFinite(codePoint) ||
        codePoint === 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
        (codePoint < 0x20 && codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d)
      ) {
        throw new Error(`Invalid XML in ${label}: illegal character reference ${match[0]} in ${context}`);
      }
    }
    idx = text.indexOf('&', idx + match[0].length);
  }
}

function assertValidSvgXml(svg, label = 'svg') {
  if (typeof svg !== 'string' || svg.trim().length === 0) {
    throw new Error(`Invalid XML in ${label}: SVG content must be a non-empty string`);
  }
  if (ILLEGAL_XML_CHAR_RE.test(svg)) {
    throw new Error(`Invalid XML in ${label}: illegal XML control character`);
  }

  const trimmed = svg.trim();
  if (!trimmed.startsWith('<svg') || !trimmed.endsWith('</svg>')) {
    throw new Error(`Invalid XML in ${label}: SVG must start with <svg and end with </svg>`);
  }

  const stack = [];
  let rootCount = 0;
  let i = 0;
  const len = trimmed.length;

  while (i < len) {
    if (trimmed[i] === '<') {
      if (trimmed.startsWith('<!--', i)) {
        const end = trimmed.indexOf('-->', i + 4);
        if (end === -1) {
          throw new Error(`Invalid XML in ${label}: unclosed XML comment`);
        }
        const body = trimmed.slice(i + 4, end);
        if (body.includes('--')) {
          throw new Error(`Invalid XML in ${label}: '--' is forbidden inside XML comment`);
        }
        if (body.endsWith('-')) {
          throw new Error(`Invalid XML in ${label}: comment cannot end with '--->'`);
        }
        i = end + 3;
        continue;
      }

      if (trimmed.startsWith('<!', i) || trimmed.startsWith('<?', i)) {
        throw new Error(`Invalid XML in ${label}: unsupported XML declaration/markup at offset ${i}`);
      }

      if (trimmed[i + 1] === '/') {
        const closeEnd = trimmed.indexOf('>', i + 2);
        if (closeEnd === -1) {
          throw new Error(`Invalid XML in ${label}: unclosed closing tag at offset ${i}`);
        }
        const rawName = trimmed.slice(i + 2, closeEnd).trimEnd();
        if (!XML_NAME_RE.test(rawName)) {
          throw new Error(`Invalid XML in ${label}: invalid closing tag name "${rawName}"`);
        }
        if (stack.length === 0) {
          throw new Error(`Invalid XML in ${label}: unexpected closing tag </${rawName}>`);
        }
        const expected = stack.pop();
        if (expected !== rawName) {
          throw new Error(`Invalid XML in ${label}: mismatched closing tag </${rawName}>, expected </${expected}>`);
        }
        i = closeEnd + 1;
        continue;
      }

      let j = i + 1;
      while (j < len && !/[\s/>]/.test(trimmed[j])) j++;
      const tagName = trimmed.slice(i + 1, j);
      if (!XML_NAME_RE.test(tagName)) {
        throw new Error(`Invalid XML in ${label}: invalid tag name "${tagName}" at offset ${i}`);
      }
      if (stack.length === 0) {
        rootCount++;
        if (rootCount > 1) {
          throw new Error(`Invalid XML in ${label}: multiple root elements`);
        }
        if (tagName !== 'svg') {
          throw new Error(`Invalid XML in ${label}: root element must be <svg>, got <${tagName}>`);
        }
      }

      const seenAttrs = new Set();
      let selfClosing = false;
      let tagClosed = false;
      while (j < len) {
        const wsStart = j;
        while (j < len && /\s/.test(trimmed[j])) j++;
        if (j >= len) {
          throw new Error(`Invalid XML in ${label}: unclosed start tag <${tagName}>`);
        }
        if (trimmed[j] === '>') {
          tagClosed = true;
          j++;
          break;
        }
        if (trimmed[j] === '/' && trimmed[j + 1] === '>') {
          selfClosing = true;
          tagClosed = true;
          j += 2;
          break;
        }
        if (j === wsStart) {
          throw new Error(`Invalid XML in ${label}: missing whitespace before attribute in <${tagName}>`);
        }

        const attrNameStart = j;
        while (j < len && !/[\s=/>]/.test(trimmed[j])) j++;
        const attrName = trimmed.slice(attrNameStart, j);
        if (!XML_NAME_RE.test(attrName)) {
          throw new Error(`Invalid XML in ${label}: invalid attribute name "${attrName}" on <${tagName}>`);
        }
        if (seenAttrs.has(attrName)) {
          throw new Error(`Invalid XML in ${label}: duplicate attribute "${attrName}" on <${tagName}>`);
        }
        seenAttrs.add(attrName);

        while (j < len && /\s/.test(trimmed[j])) j++;
        if (trimmed[j] !== '=') {
          throw new Error(`Invalid XML in ${label}: expected '=' after attribute "${attrName}" on <${tagName}>`);
        }
        j++;
        while (j < len && /\s/.test(trimmed[j])) j++;
        const quote = trimmed[j];
        if (quote !== '"' && quote !== "'") {
          throw new Error(`Invalid XML in ${label}: unquoted attribute value for "${attrName}" on <${tagName}>`);
        }
        j++;
        const valStart = j;
        while (j < len && trimmed[j] !== quote) {
          if (trimmed[j] === '<') {
            throw new Error(`Invalid XML in ${label}: unescaped '<' in attribute "${attrName}" on <${tagName}>`);
          }
          j++;
        }
        if (j >= len) {
          throw new Error(`Invalid XML in ${label}: unclosed attribute "${attrName}" on <${tagName}>`);
        }
        const attrVal = trimmed.slice(valStart, j);
        validateXmlEntities(attrVal, `attribute "${attrName}" on <${tagName}>`, label);
        j++;
      }

      if (!tagClosed) {
        throw new Error(`Invalid XML in ${label}: unclosed start tag <${tagName}>`);
      }

      if (!selfClosing) {
        stack.push(tagName);
      }
      i = j;
      continue;
    }

    const nextLt = trimmed.indexOf('<', i);
    const textEnd = nextLt === -1 ? len : nextLt;
    const text = trimmed.slice(i, textEnd);
    if (stack.length === 0 && text.trim().length > 0) {
      throw new Error(`Invalid XML in ${label}: unexpected text outside root <svg>`);
    }
    if (text.includes(']]>')) {
      throw new Error(`Invalid XML in ${label}: forbidden ']]>' sequence in text content`);
    }
    validateXmlEntities(text, 'text content', label);
    i = textEnd;
  }

  if (rootCount !== 1) {
    throw new Error(`Invalid XML in ${label}: expected exactly 1 <svg> root element`);
  }
  if (stack.length > 0) {
    throw new Error(`Invalid XML in ${label}: unclosed tag(s): ${stack.join(', ')}`);
  }

  return svg;
}

function buildEmblemSvg(persona, scheme) {
  const pal = PALETTES[persona][scheme];
  const delta = buildDeltaGeometry(256, 246, 430);
  const deltaPath = `${polygonToSvgPath(delta.outer)} ${polygonToSvgPath(delta.inner)}`;
  const starPath = polarisSvgPath(364, 154, 100);
  const personaName = persona === 'dana' ? 'Delta Dana' : 'Delta Dave';
  const ariaLabel = `${personaName} (MeasureUp) — ${pal.name}`;
  const titleText = `MeasureUp — ${personaName} (${pal.name})`;
  const bgId = `bg-${persona}-${scheme}`;
  const glowId = `glow-${persona}-${scheme}`;
  const glowOpacity = scheme === 'dark' ? '0.36' : '0.20';
  const gridOpacity = scheme === 'dark' ? '0.45' : '0.60';

  const motifSvg =
    persona === 'dana'
      ? `  <!-- Confidence-Interval Caliper -->
  <line x1="138" y1="382" x2="374" y2="382" stroke="${escapeXml(pal.ink)}" stroke-opacity="0.88" stroke-width="6" stroke-linecap="round"/>
  <line x1="138" y1="364" x2="138" y2="400" stroke="${escapeXml(pal.primary)}" stroke-width="6" stroke-linecap="round"/>
  <line x1="374" y1="364" x2="374" y2="400" stroke="${escapeXml(pal.secondary)}" stroke-width="6" stroke-linecap="round"/>
  <line x1="158" y1="382" x2="358" y2="382" stroke="${escapeXml(pal.secondary)}" stroke-width="10" stroke-linecap="round"/>
  <circle cx="274" cy="382" r="14" fill="${escapeXml(pal.primary)}"/>
  <circle cx="274" cy="382" r="6" fill="${escapeXml(pal.card)}"/>`
      : `  <!-- Dual-Arm SRM 50/50 Balance Bar -->
  <line x1="134" y1="378" x2="378" y2="378" stroke="${escapeXml(pal.ink)}" stroke-opacity="0.9" stroke-width="7" stroke-linecap="round"/>
  <rect x="128" y="356" width="62" height="15" rx="5" fill="${escapeXml(pal.primary)}"/>
  <rect x="322" y="356" width="62" height="15" rx="5" fill="${escapeXml(pal.secondary)}"/>
  <polygon points="256,382 275,408 237,408" fill="${escapeXml(pal.primary)}"/>`;

  const gridLines = [];
  for (let i = 64; i < 512; i += 64) {
    gridLines.push(`    <line x1="${i}" y1="24" x2="${i}" y2="488"/>`);
    gridLines.push(`    <line x1="24" y1="${i}" x2="488" y2="${i}"/>`);
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="${escapeXml(ariaLabel)}">
  <title>${escapeXml(titleText)}</title>
  <defs>
    <linearGradient id="${escapeXml(bgId)}" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${escapeXml(pal.bg0)}"/>
      <stop offset="100%" stop-color="${escapeXml(pal.bg1)}"/>
    </linearGradient>
    <radialGradient id="${escapeXml(glowId)}" cx="364" cy="154" r="96" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="${escapeXml(pal.starGlow)}" stop-opacity="${escapeXml(glowOpacity)}"/>
      <stop offset="100%" stop-color="${escapeXml(pal.starGlow)}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect x="6" y="6" width="500" height="500" rx="92" fill="url(#${escapeXml(bgId)})" stroke="${escapeXml(pal.border)}" stroke-width="6"/>
  <g stroke="${escapeXml(pal.grid)}" stroke-opacity="${escapeXml(gridOpacity)}" stroke-width="1">
${gridLines.join('\n')}
  </g>
  <circle cx="364" cy="154" r="96" fill="url(#${escapeXml(glowId)})"/>
  <path d="${escapeXml(deltaPath)}" fill="${escapeXml(pal.primary)}" fill-rule="evenodd"/>
  <line x1="208" y1="286" x2="292" y2="286" stroke="${escapeXml(pal.secondary)}" stroke-width="4" stroke-linecap="round"/>
${motifSvg}
  <path d="${escapeXml(starPath)}" fill="${escapeXml(pal.star)}"/>
</svg>
`;
  return assertValidSvgXml(svg, `emblem(${persona},${scheme})`);
}

function buildHeroSvg(scheme) {
  const palDana = PALETTES.dana[scheme];
  const palDave = PALETTES.dave[scheme];
  const danaDelta = buildDeltaGeometry(171, 180, 174);
  const daveDelta = buildDeltaGeometry(1029, 180, 174);
  const danaDeltaD = `${polygonToSvgPath(danaDelta.outer)} ${polygonToSvgPath(danaDelta.inner)}`;
  const daveDeltaD = `${polygonToSvgPath(daveDelta.outer)} ${polygonToSvgPath(daveDelta.inner)}`;
  const heroBgId = `hero-bg-${scheme}`;
  const gridOpacity = scheme === 'dark' ? '0.42' : '0.52';
  const ariaLabel = `MeasureUp — Delta Dana and Delta Dave Hero (${palDana.name})`;
  const titleText = `MeasureUp — Delta Dana / Delta Dave (${palDana.name})`;

  const grid = [];
  for (let x = 40; x < 1200; x += 40) grid.push(`    <line x1="${x}" y1="16" x2="${x}" y2="404"/>`);
  for (let y = 40; y < 420; y += 40) grid.push(`    <line x1="16" y1="${y}" x2="1184" y2="${y}"/>`);

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 420" width="1200" height="420" role="img" aria-label="${escapeXml(ariaLabel)}">
  <title>${escapeXml(titleText)}</title>
  <defs>
    <linearGradient id="${escapeXml(heroBgId)}" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${escapeXml(palDana.bg0)}"/>
      <stop offset="100%" stop-color="${escapeXml(palDana.bg1)}"/>
    </linearGradient>
  </defs>
  <rect x="2" y="2" width="1196" height="416" rx="28" fill="url(#${escapeXml(heroBgId)})" stroke="${escapeXml(palDana.border)}" stroke-width="3"/>
  <g stroke="${escapeXml(palDana.grid)}" stroke-opacity="${escapeXml(gridOpacity)}" stroke-width="1">
${grid.join('\n')}
  </g>
  <rect x="36" y="24" width="560" height="6" rx="3" fill="${escapeXml(palDana.primary)}"/>
  <rect x="604" y="24" width="560" height="6" rx="3" fill="${escapeXml(palDave.primary)}"/>
  <!-- Delta Dana Emblem Panel -->
  <rect x="46" y="60" width="250" height="300" rx="22" fill="${escapeXml(palDana.card)}" fill-opacity="0.95" stroke="${escapeXml(palDana.border)}" stroke-width="2"/>
  <path d="${escapeXml(danaDeltaD)}" fill="${escapeXml(palDana.primary)}" fill-rule="evenodd"/>
  <path d="${escapeXml(polarisSvgPath(221, 138, 46))}" fill="${escapeXml(palDana.star)}"/>
  <line x1="116" y1="244" x2="226" y2="244" stroke="${escapeXml(palDana.secondary)}" stroke-width="5" stroke-linecap="round"/>
  <line x1="116" y1="234" x2="116" y2="254" stroke="${escapeXml(palDana.primary)}" stroke-width="4" stroke-linecap="round"/>
  <line x1="226" y1="234" x2="226" y2="254" stroke="${escapeXml(palDana.secondary)}" stroke-width="4" stroke-linecap="round"/>
  <circle cx="179" cy="244" r="7" fill="${escapeXml(palDana.primary)}"/>
  <text x="171" y="302" text-anchor="middle" fill="${escapeXml(palDana.ink)}" font-family="${FONT_FAMILIES.serif}" font-size="22" font-weight="700">${escapeXml('Delta Dana')}</text>
  <text x="171" y="328" text-anchor="middle" fill="${escapeXml(palDana.inkMuted)}" font-family="${FONT_FAMILIES.mono}" font-size="12" letter-spacing="1">${escapeXml('DEFAULT · CI CALIPER')}</text>
  <!-- Delta Dave Emblem Panel -->
  <rect x="904" y="60" width="250" height="300" rx="22" fill="${escapeXml(palDave.card)}" fill-opacity="0.95" stroke="${escapeXml(palDave.border)}" stroke-width="2"/>
  <path d="${escapeXml(daveDeltaD)}" fill="${escapeXml(palDave.primary)}" fill-rule="evenodd"/>
  <path d="${escapeXml(polarisSvgPath(1079, 138, 46))}" fill="${escapeXml(palDave.star)}"/>
  <line x1="974" y1="244" x2="1084" y2="244" stroke="${escapeXml(palDave.ink)}" stroke-width="5" stroke-linecap="round"/>
  <rect x="970" y="232" width="28" height="8" rx="3" fill="${escapeXml(palDave.primary)}"/>
  <rect x="1060" y="232" width="28" height="8" rx="3" fill="${escapeXml(palDave.secondary)}"/>
  <polygon points="1029,246 1039,260 1019,260" fill="${escapeXml(palDave.primary)}"/>
  <text x="1029" y="302" text-anchor="middle" fill="${escapeXml(palDave.ink)}" font-family="${FONT_FAMILIES.serif}" font-size="22" font-weight="700">${escapeXml('Delta Dave')}</text>
  <text x="1029" y="328" text-anchor="middle" fill="${escapeXml(palDave.inkMuted)}" font-family="${FONT_FAMILIES.mono}" font-size="12" letter-spacing="1">${escapeXml('COMPANION · SRM BAR')}</text>
  <!-- Center Editorial Lockup -->
  <text x="600" y="88" text-anchor="middle" fill="${escapeXml(palDana.secondary)}" font-family="${FONT_FAMILIES.mono}" font-size="13" font-weight="700" letter-spacing="2.4">${escapeXml('CREW UNIVERSE · GROWTH SQUAD')}</text>
  <text x="586" y="164" text-anchor="middle" fill="${escapeXml(palDana.ink)}" font-family="${FONT_FAMILIES.serif}" font-size="68" font-weight="700" letter-spacing="1">${escapeXml('MeasureUp')}</text>
  <path d="${escapeXml(polarisSvgPath(788, 128, 36))}" fill="${escapeXml(palDana.star)}"/>
  <text x="600" y="204" text-anchor="middle" fill="${escapeXml(palDana.inkMuted)}" font-family="${FONT_FAMILIES.sans}" font-size="17" font-weight="600">${escapeXml('Data, Analytics & Unit Economics — Proving Verified Value')}</text>
  <line x1="340" y1="228" x2="860" y2="228" stroke="${escapeXml(palDana.border)}" stroke-width="1.5"/>
  <!-- 3 Non-Negotiable Gates -->
  <rect x="360" y="246" width="480" height="30" rx="15" fill="${escapeXml(palDana.card)}" stroke="${escapeXml(palDana.primary)}" stroke-width="1.8"/>
  <circle cx="382" cy="261" r="5" fill="${escapeXml(palDana.primary)}"/>
  <text x="606" y="266" text-anchor="middle" fill="${escapeXml(palDana.ink)}" font-family="${FONT_FAMILIES.mono}" font-size="13.5" font-weight="700">${escapeXml('INSTRUMENTED-CLEAN · ZERO PII / CUI / PHI / PAN')}</text>
  <rect x="360" y="286" width="480" height="30" rx="15" fill="${escapeXml(palDana.card)}" stroke="${escapeXml(palDana.secondary)}" stroke-width="1.8"/>
  <circle cx="382" cy="301" r="5" fill="${escapeXml(palDana.secondary)}"/>
  <text x="606" y="306" text-anchor="middle" fill="${escapeXml(palDana.ink)}" font-family="${FONT_FAMILIES.mono}" font-size="13.5" font-weight="700">${escapeXml('STATISTICALLY-HONEST · SRM P>=0.01 · 95% CI · IQR')}</text>
  <rect x="360" y="326" width="480" height="30" rx="15" fill="${escapeXml(palDana.card)}" stroke="${escapeXml(palDave.primary)}" stroke-width="1.8"/>
  <circle cx="382" cy="341" r="5" fill="${escapeXml(palDave.primary)}"/>
  <text x="606" y="346" text-anchor="middle" fill="${escapeXml(palDana.ink)}" font-family="${FONT_FAMILIES.mono}" font-size="13.5" font-weight="700">${escapeXml('MARGIN-POSITIVE · VV/$ · CREW-BENCH · INV-DC-03')}</text>
  <text x="600" y="388" text-anchor="middle" fill="${escapeXml(palDana.inkMuted)}" font-family="${FONT_FAMILIES.mono}" font-size="12" letter-spacing="1.2">${escapeXml('DUAL ADAPTIVE · LEDGER LIGHT / TERMINAL SLATE DARK · DIDOT C✦ HARMONY')}</text>
</svg>
`;
  return assertValidSvgXml(svg, `hero(${scheme})`);
}

function buildBadgeSvg(persona, scheme) {
  const pal = PALETTES[persona][scheme];
  const delta = buildDeltaGeometry(34, 29, 44);
  const deltaD = `${polygonToSvgPath(delta.outer)} ${polygonToSvgPath(delta.inner)}`;
  const label = persona === 'dana' ? 'MeasureUp · Dana' : 'MeasureUp · Dave';
  const ariaLabel = `${label}: Instrumented-Clean, Statistically-Honest, Margin-Positive`;
  const titleText = `${label} — Instrumented-Clean · Statistically-Honest · Margin-Positive (${pal.name})`;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 912 56" width="912" height="56" role="img" aria-label="${escapeXml(ariaLabel)}">
  <title>${escapeXml(titleText)}</title>
  <rect x="1" y="1" width="910" height="54" rx="12" fill="${escapeXml(pal.badgeBg)}" stroke="${escapeXml(pal.border)}" stroke-width="2"/>
  <rect x="2" y="2" width="274" height="52" rx="10" fill="${escapeXml(pal.badgeLeftBg)}"/>
  <path d="${escapeXml(deltaD)}" fill="${escapeXml(pal.badgeLeftInk)}" fill-rule="evenodd"/>
  <path d="${escapeXml(polarisSvgPath(54, 17, 18))}" fill="${escapeXml(pal.secondary)}"/>
  <text x="72" y="35" fill="${escapeXml(pal.badgeLeftInk)}" font-family="${FONT_FAMILIES.mono}" font-size="18" font-weight="700" letter-spacing="0.8">${escapeXml(label.toUpperCase())}</text>
  <text x="586" y="34" text-anchor="middle" fill="${escapeXml(pal.ink)}" font-family="${FONT_FAMILIES.mono}" font-size="15.5" font-weight="700" letter-spacing="0.5">${escapeXml('INSTRUMENTED-CLEAN · STATISTICALLY-HONEST · MARGIN-POSITIVE')}</text>
  <circle cx="892" cy="28" r="5" fill="${escapeXml(pal.primary)}"/>
</svg>
`;
  return assertValidSvgXml(svg, `badge(${persona},${scheme})`);
}

// Canonical Light-identity + Dual-Variant Seal Naming & Polarity Contract
const SEAL_TARGETS = [
  ['assets/seal', 'dana', 'light'],
  ['assets/seal-light', 'dana', 'light'],
  ['assets/seal-dark', 'dana', 'dark'],
  ['assets/seal-dana', 'dana', 'light'],
  ['assets/seal-dana-light', 'dana', 'light'],
  ['assets/seal-dana-dark', 'dana', 'dark'],
  ['assets/seal-dave', 'dave', 'light'],
  ['assets/seal-dave-light', 'dave', 'light'],
  ['assets/seal-dave-dark', 'dave', 'dark'],
];

const _sealPngCache = new Map();

function getCanonicalSealPngBuffer(persona, scheme, portrait = null) {
  const key = `${persona}:${scheme}`;
  if (!portrait && _sealPngCache.has(key)) {
    return _sealPngCache.get(key);
  }
  const resolvedPortrait = portrait || loadPersonaPortrait(persona);
  const surf = renderSealPng(persona, scheme, resolvedPortrait);
  const buf = encodePng(512, 512, surf.rgba);
  if (!portrait) {
    _sealPngCache.set(key, buf);
  }
  return buf;
}

function buildSealSvg(persona, scheme, pngBuffer = null) {
  const pal = PALETTES[persona][scheme];
  const name = persona === 'dana' ? 'Delta Dana' : 'Delta Dave';
  const polarity = scheme === 'dark' ? 'Dark' : 'Light';
  const ariaLabel = `MeasureUp 3-Gate Verification Seal — ${name} (${polarity}): Instrumented-Clean, Statistically-Honest, Margin-Positive`;
  const titleText = `MeasureUp Verification Seal — ${name} (${pal.name})`;
  const pngBuf = Buffer.isBuffer(pngBuffer) ? pngBuffer : getCanonicalSealPngBuffer(persona, scheme);
  const dataUri = `data:image/png;base64,${pngBuf.toString('base64')}`;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="${escapeXml(ariaLabel)}">
  <title>${escapeXml(titleText)}</title>
  <image href="${dataUri}" x="0" y="0" width="512" height="512"/>
</svg>
`;
  return assertValidSvgXml(svg, `seal(${persona},${scheme})`);
}

// ---------------------------------------------------------------------------
// 7. Build Driver
// ---------------------------------------------------------------------------

function writeAsset(relPath, content) {
  if (relPath.endsWith('.svg')) {
    assertValidSvgXml(String(content), relPath);
  }
  const full = path.join(ROOT, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  fs.writeFileSync(full, buf);
  return { relPath, bytes: buf.length };
}

function buildSvgAssets() {
  const outputs = [];

  const danaLightSvg = buildEmblemSvg('dana', 'light');
  const danaDarkSvg = buildEmblemSvg('dana', 'dark');
  const daveLightSvg = buildEmblemSvg('dave', 'light');
  const daveDarkSvg = buildEmblemSvg('dave', 'dark');

  outputs.push(writeAsset('assets/logo.svg', danaLightSvg));
  outputs.push(writeAsset('assets/logo-dark.svg', danaDarkSvg));
  outputs.push(writeAsset('assets/dana.svg', danaLightSvg));
  outputs.push(writeAsset('assets/dana-dark.svg', danaDarkSvg));
  outputs.push(writeAsset('assets/dave.svg', daveLightSvg));
  outputs.push(writeAsset('assets/dave-dark.svg', daveDarkSvg));

  outputs.push(writeAsset('assets/hero.svg', buildHeroSvg('light')));
  outputs.push(writeAsset('assets/hero-dark.svg', buildHeroSvg('dark')));

  const badgePairs = [
    ['assets/badge', 'dana', 'light'],
    ['assets/badge-dark', 'dana', 'dark'],
    ['assets/badge-dave', 'dave', 'light'],
    ['assets/badge-dave-dark', 'dave', 'dark'],
  ];
  for (const [base, persona, scheme] of badgePairs) {
    outputs.push(writeAsset(`${base}.svg`, buildBadgeSvg(persona, scheme)));
  }

  for (const [base, persona, scheme] of SEAL_TARGETS) {
    outputs.push(writeAsset(`${base}.svg`, buildSealSvg(persona, scheme)));
  }

  return outputs;
}

function buildBadgeAndSealPngs(options = {}) {
  const includeSealSvgs = options.includeSealSvgs !== false;
  const outputs = [];
  const portraits = {
    dana: loadPersonaPortrait('dana'),
    dave: loadPersonaPortrait('dave'),
  };

  // Badges (912x56 Light + Dark × Dana + Dave PNG)
  const badgePairs = [
    ['assets/badge', 'dana', 'light'],
    ['assets/badge-dark', 'dana', 'dark'],
    ['assets/badge-dave', 'dave', 'light'],
    ['assets/badge-dave-dark', 'dave', 'dark'],
  ];
  for (const [base, persona, scheme] of badgePairs) {
    const surf = renderBadgePng(persona, scheme, portraits[persona]);
    outputs.push(writeAsset(`${base}.png`, encodePng(912, 56, surf.rgba)));
  }

  // Verification Seals (512x512 Canonical Serrated Tax-Stamp Medallions — exact PNG/SVG parity)
  const sealBuffers = new Map();
  for (const [base, persona, scheme] of SEAL_TARGETS) {
    const key = `${persona}:${scheme}`;
    if (!sealBuffers.has(key)) {
      const surf = renderSealPng(persona, scheme, portraits[persona]);
      const buf = encodePng(512, 512, surf.rgba);
      sealBuffers.set(key, buf);
      _sealPngCache.set(key, buf);
    }
    const pngBuf = sealBuffers.get(key);
    outputs.push(writeAsset(`${base}.png`, pngBuf));
    if (includeSealSvgs) {
      outputs.push(writeAsset(`${base}.svg`, buildSealSvg(persona, scheme, pngBuf)));
    }
  }

  return outputs;
}

function buildAllAssets() {
  // Capture bespoke portraits before regenerating emblems so derived badges & seals keep portraits
  const badgeAndSealOutputs = buildBadgeAndSealPngs({ includeSealSvgs: false });
  const outputs = [...buildSvgAssets()];

  // 1. Logos & Alter-Ego Emblems (512x512 PNG)
  const danaLight512 = renderEmblemPng(512, 'dana', 'light', false);
  const danaDark512 = renderEmblemPng(512, 'dana', 'dark', false);
  const daveLight512 = renderEmblemPng(512, 'dave', 'light', false);
  const daveDark512 = renderEmblemPng(512, 'dave', 'dark', false);

  const danaLightPng = encodePng(512, 512, danaLight512.rgba);
  const danaDarkPng = encodePng(512, 512, danaDark512.rgba);
  const daveLightPng = encodePng(512, 512, daveLight512.rgba);
  const daveDarkPng = encodePng(512, 512, daveDark512.rgba);

  outputs.push(writeAsset('assets/logo.png', danaLightPng));
  outputs.push(writeAsset('assets/logo-dark.png', danaDarkPng));
  outputs.push(writeAsset('assets/dana.png', danaLightPng));
  outputs.push(writeAsset('assets/dana-dark.png', danaDarkPng));
  outputs.push(writeAsset('assets/dave.png', daveLightPng));
  outputs.push(writeAsset('assets/dave-dark.png', daveDarkPng));

  // 2. Hero Banners (1200x420 Light + Dark PNG)
  const heroLightSurf = renderHeroPng('light');
  const heroDarkSurf = renderHeroPng('dark');
  outputs.push(writeAsset('assets/hero.png', encodePng(1200, 420, heroLightSurf.rgba)));
  outputs.push(writeAsset('assets/hero-dark.png', encodePng(1200, 420, heroDarkSurf.rgba)));

  // 3 & 4. Badges (912x56) and Verification Seals (512x512)
  outputs.push(...badgeAndSealOutputs);

  // 5. High-Resolution OS Icons, Multi-Res ICOs & macOS ICNS (Dana default + Dave companion)
  const danaMaster1024 = renderEmblemPng(1024, 'dana', 'light', true).rgba;
  const danaSizes = [1024, 512, 256, 192, 180, 128, 64, 48, 32, 16];
  const danaRgba = new Map();
  const danaPng = new Map();
  for (const sz of danaSizes) {
    const rgba = sz === 1024 ? danaMaster1024 : downsampleRgba(danaMaster1024, 1024, sz);
    danaRgba.set(sz, rgba);
    danaPng.set(sz, encodePng(sz, sz, rgba));
  }

  const danaIco = encodeIco(
    [16, 32, 48, 64, 128, 256].map((sz) => ({
      size: sz,
      rgba: danaRgba.get(sz),
      png: danaPng.get(sz),
    }))
  );
  const danaIcns = encodeIcns(danaPng);

  outputs.push(writeAsset('favicon.ico', danaIco));
  outputs.push(writeAsset('assets/favicon.ico', danaIco));
  outputs.push(writeAsset('assets/icons/apple-touch-icon.png', danaPng.get(180)));
  outputs.push(writeAsset('assets/icons/favicon-16x16.png', danaPng.get(16)));
  outputs.push(writeAsset('assets/icons/favicon-32x32.png', danaPng.get(32)));
  outputs.push(writeAsset('assets/icons/favicon-48x48.png', danaPng.get(48)));
  outputs.push(writeAsset('assets/icons/icon-192.png', danaPng.get(192)));
  outputs.push(writeAsset('assets/icons/icon-512.png', danaPng.get(512)));
  outputs.push(writeAsset('assets/icons/icon-1024.png', danaPng.get(1024)));
  outputs.push(writeAsset('assets/icons/measureup.icns', danaIcns));

  const daveMaster512 = renderEmblemPng(512, 'dave', 'light', true).rgba;
  const daveIcoFrames = [16, 32, 48, 64, 128, 256].map((sz) => {
    const rgba = downsampleRgba(daveMaster512, 512, sz);
    return { size: sz, rgba, png: encodePng(sz, sz, rgba) };
  });
  outputs.push(writeAsset('assets/icons/dave-favicon.ico', encodeIco(daveIcoFrames)));
  outputs.push(writeAsset('assets/icons/dave-icon-512.png', encodePng(512, 512, daveMaster512)));

  return outputs;
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  const svgOnly = args.has('--svg-only');
  const badgesSealsOnly = args.has('--badges-seals-only');
  const written = svgOnly
    ? buildSvgAssets()
    : badgesSealsOnly
      ? buildBadgeAndSealPngs()
      : buildAllAssets();
  const totalBytes = written.reduce((sum, item) => sum + item.bytes, 0);
  const scope = svgOnly
    ? 'SVG assets'
    : badgesSealsOnly
      ? 'portrait badges & canonical seals (PNG + SVG)'
      : 'brand kit';
  console.log(`MeasureUp ${scope} generated: ${written.length} files (${totalBytes} bytes total)`);
}

module.exports = {
  PALETTES,
  FONT_FAMILIES,
  SEAL_TARGETS,
  escapeXml,
  assertValidSvgXml,
  decodePng,
  encodePng,
  encodeIco,
  encodeIcns,
  downsampleLanczos,
  loadPersonaPortrait,
  renderSealPng,
  buildEmblemSvg,
  buildHeroSvg,
  buildBadgeSvg,
  buildSealSvg,
  buildSvgAssets,
  buildBadgeAndSealPngs,
  buildAllAssets,
};
