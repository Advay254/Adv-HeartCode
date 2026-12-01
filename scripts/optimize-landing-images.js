#!/usr/bin/env node
// One-off helper: converts the PNGs in public/images/landing/ to responsive
// WebP files next to them. Re-run it only when a source PNG changes:
//   node scripts/optimize-landing-images.js
// The generated files are committed, so nothing here runs in production.
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const DIR = path.join(__dirname, '..', 'public', 'images', 'landing');
// Largest size on screen is well under 600 CSS px, so 480 and 800 wide
// variants cover 1x and 2x phones and desktop.
const WIDTHS = [480, 800];
// hero-girl is above the fold and gets a tighter byte budget.
const BUDGET = { 'hero-girl': 120 * 1024 };
const DEFAULT_BUDGET = 80 * 1024;

async function encode(file, width, budget) {
  let quality = 82;
  for (;;) {
    const buf = await sharp(path.join(DIR, file))
      .resize({ width, withoutEnlargement: true })
      .webp({ quality, effort: 6, alphaQuality: 80 })
      .toBuffer();
    if (buf.length <= budget || quality <= 40) return { buf, quality };
    quality -= 6;
  }
}

(async () => {
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.png'));
  for (const file of files) {
    const base = file.replace(/\.png$/, '');
    const meta = await sharp(path.join(DIR, file)).metadata();
    const budget = BUDGET[base] || DEFAULT_BUDGET;
    // Files are named -sm (480 wide) and -lg (up to 800 wide, never
    // upscaled). The real pixel sizes live in lib/landingImageAssets.js.
    const names = ['sm', 'lg'];
    for (let i = 0; i < WIDTHS.length; i++) {
      const width = Math.min(WIDTHS[i], meta.width);
      const { buf, quality } = await encode(file, width, budget);
      const out = `${base}-${names[i]}.webp`;
      fs.writeFileSync(path.join(DIR, out), buf);
      console.log(`${out}  ${width}px  ${(buf.length / 1024).toFixed(1)} KB  q${quality}`);
    }
  }
})().catch((e) => { console.error(e); process.exit(1); });
