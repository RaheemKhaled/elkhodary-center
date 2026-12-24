/**
 * خط Cairo من غير ما البرنامج يستنى النت
 * - الخط بيتحمّل في الخلفية مرة واحدة ويتحفظ على الجهاز، وبعدها بيشتغل أوفلاين في الشاشات والفواتير.
 * - لو لسه متحفظش ومفيش نت: البرنامج بيشتغل فوراً بخط الويندوز.
 * ممنوع يتحط @import لخط من النت في أي CSS أو HTML: بيوقف فتح البرنامج وحفظ الـ PDF لما النت يقطع.
 */

import { db } from '../db/indexeddb.js';

const KEY = 'cairoFontCss_v1';
const CSS_URL = 'https://fonts.googleapis.com/css2?family=Cairo:wght@400;600;700;800;900&display=swap';
const TIMEOUT_MS = 20000;

let css = '';
let downloading = false;

async function download() {
  const text = await (await fetch(CSS_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) })).text();
  // العربي واللاتيني بس
  const blocks = [...text.matchAll(/\/\*\s*(arabic|latin)\s*\*\/\s*(@font-face\s*{[^}]*})/g)].map(m => m[2]);
  if (!blocks.length) throw new Error('font css format');
  const urlOf = (b) => b.match(/url\((https:[^)]+)\)/)?.[1];
  // نفس الملف ممكن يخدم كل الأوزان: يتخزن مرة واحدة بمدى أوزان
  const groups = new Map();
  for (const b of blocks) {
    const url = urlOf(b);
    if (!url) continue;
    const weight = Number(b.match(/font-weight:\s*(\d+)/)?.[1]) || 400;
    const g = groups.get(url) || { block: b, min: weight, max: weight };
    g.min = Math.min(g.min, weight);
    g.max = Math.max(g.max, weight);
    groups.set(url, g);
  }
  const out = [];
  for (const [url, g] of groups) {
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`font HTTP ${res.status}`);
    const blob = await res.blob();
    const data = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
    out.push(g.block.replace(url, data).replace(/font-weight:\s*\d+/, `font-weight: ${g.min === g.max ? g.min : `${g.min} ${g.max}`}`));
  }
  return out.join('\n');
}

function applyToPage() {
  if (!css || document.getElementById('cairoFontStyle')) return;
  const el = document.createElement('style');
  el.id = 'cairoFontStyle';
  el.textContent = css;
  document.head.appendChild(el);
}

async function fetchInBackground() {
  if (css || downloading) return;
  downloading = true;
  try {
    css = await download();
    applyToPage();
    await db.put('settings', { key: KEY, value: css }, false);
  } catch (e) {
    console.warn('الخط هيتحمّل لما النت يرجع:', e.message);
  } finally {
    downloading = false;
  }
}

export const fontService = {
  // CSS الخط المحفوظ (أو فاضي) لصفحات الفواتير والتقارير. مش بيستنى النت أبداً
  css: () => css,

  async start() {
    try { css = (await db.get('settings', KEY))?.value || ''; } catch (e) { css = ''; }
    applyToPage();
    window.addEventListener('online', fetchInBackground);
    fetchInBackground();
  }
};
