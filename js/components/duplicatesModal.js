/**
 * الفواتير المكررة (للمدير بس)
 * بتجمع الفواتير اللي ليها نفس العميل ونفس اليوم ونفس المبلغ، والمدير يختار يمسح إيه.
 * مفيش حاجة بتتعلّم لوحدها، ولازم تفضل فاتورة واحدة على الأقل في كل مجموعة.
 */

import { db } from '../db/indexeddb.js';
import { authService } from '../services/authService.js';
import { localBackupService } from '../services/localBackupService.js';
import { modal } from './modal.js';
import { toast } from './toast.js';

const esc = (v) => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const money = (n) => `${(Number(n) || 0).toLocaleString('en-US')} ج.م`;
const dayOf = (iso) => new Date(iso).toLocaleDateString('en-CA');
const madeAt = (inv) => new Date(inv.createdAt || inv.date);

const itemLabel = (x) => `${x.name || ''}${Number(x.quantity) > 1 ? ` ${x.quantity}` : ''}`;
const itemsText = (inv) => [...(inv.services || []), ...(inv.parts || [])].map(itemLabel).join('، ');
// بصمة الخدمات والقطع بأسعارها (من غير ترتيب) + نمرة العربية
const signature = (inv) => JSON.stringify([
  String(inv.plateFull || '').replace(/\s/g, ''),
  [...(inv.services || []).map(s => ['s', s.name, Number(s.quantity) || 1, Number(s.price) || 0]),
    ...(inv.parts || []).map(p => ['p', p.name, Number(p.quantity) || 1, Number(p.unitPrice) || 0])].map(x => x.join('|')).sort()
]);

const debtCollected = (inv) => {
  const p = Array.isArray(inv.payments) ? inv.payments : [];
  return p.length > 1 || (p.length === 1 && Boolean(p[0].note) && p[0].note !== 'دفعة الفاتورة');
};

function gapText(ms) {
  const min = Math.max(0, Math.round(ms / 60000));
  if (min < 1) return 'بعدها على طول';
  if (min < 60) return `بعدها بـ ${min} دقيقة`;
  if (min < 1440) return `بعدها بـ ${Math.round(min / 60)} ساعة`;
  return `بعدها بـ ${Math.round(min / 1440)} يوم`;
}

export function findDuplicateGroups(invoices) {
  const groups = new Map();
  for (const inv of invoices) {
    const who = String(inv.customerPhone || '').replace(/\D/g, '') || inv.customerId;
    if (!who || !(inv.date || inv.createdAt)) continue;
    const key = [who, dayOf(inv.date || inv.createdAt), Number(inv.netTotal) || 0].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(inv);
  }
  return [...groups.values()]
    .filter(g => g.length > 1)
    .map(items => {
      items.sort((a, b) => madeAt(a) - madeAt(b));
      return { items, identical: new Set(items.map(signature)).size === 1 };
    })
    .sort((a, b) => (b.identical - a.identical) || (madeAt(b.items[0]) - madeAt(a.items[0])));
}

export async function showDuplicatesModal(invoiceService, onDeleted) {
  if (!authService.isManager()) { toast.error('الفواتير المكررة للمدير بس'); return; }
  let groups = [];
  const selected = new Set();

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay active';
  overlay.id = 'duplicatesModal';
  overlay.innerHTML = `
    <div class="modal-content dup-box">
      <div class="dup-top">
        <div><h2>الفواتير المكررة</h2><div class="dup-sub" id="dupCount"></div></div>
        <button type="button" class="btn btn-secondary" id="dupClose">✕ إغلاق</button>
      </div>
      <div class="dup-note">راجع كل مجموعة قبل المسح: ممكن العميل يكون جه مرتين فعلاً. مفيش حاجة متعلّم عليها غير اللي تختاره انت.</div>
      <div id="dupList" class="dup-list"></div>
      <div class="dup-foot"><strong id="dupTotal"></strong><button type="button" class="btn btn-danger" id="dupDelete">مسح المتعلّم عليه</button></div>
    </div>`;
  document.body.appendChild(overlay);
  const q = (s) => overlay.querySelector(s);

  const picked = () => groups.flatMap(g => g.items).filter(i => selected.has(i.id));
  // آخر فاتورة متبقية في المجموعة مينفعش تتعلّم
  const canPick = (g, id) => g.items.some(i => i.id !== id && !selected.has(i.id));

  const paint = () => {
    q('#dupCount').textContent = groups.length ? `نفس العميل ونفس اليوم ونفس المبلغ · عدد المجموعات: ${groups.length}` : 'نفس العميل ونفس اليوم ونفس المبلغ';
    q('#dupList').innerHTML = groups.length ? groups.map((g, gi) => {
      const f = g.items[0];
      return `
      <section class="dup-group">
        <div class="dup-head">
          <span>${esc([f.customerName, f.carInfo].filter(Boolean).join(' · '))}</span><span dir="ltr">${esc(f.customerPhone)}</span>
          <span class="dup-date" dir="ltr">${esc(dayOf(f.date || f.createdAt))}</span>
          <span class="dup-tag ${g.identical ? 'is-same' : ''}">${g.identical ? 'متطابقة تماماً' : 'نفس المبلغ والخدمات أو العربية مختلفة'}</span>
          <button type="button" class="dup-auto" data-g="${gi}">علّم على المكرر وسيب الأولى</button>
        </div>
        ${g.items.map((i, n) => `
        <div class="dup-row ${selected.has(i.id) ? 'is-picked' : ''}">
          <input type="checkbox" class="dup-check" data-g="${gi}" data-id="${esc(i.id)}" aria-label="مسح ${esc(invoiceService.invNo(i))}" ${selected.has(i.id) ? 'checked' : ''}>
          <span class="dup-no" dir="ltr">${esc(invoiceService.invNo(i))}</span>
          <span>${madeAt(i).toLocaleTimeString('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit' })}</span>
          <span class="dup-items">${esc(itemsText(i))}${debtCollected(i) ? '<b class="dup-debt">اتحصّل عليها آجل</b>' : ''}${Number(i.remainingBalance) > 0 ? `<b class="dup-debt">باقي ${money(i.remainingBalance)}</b>` : ''}</span>
          <strong>${money(i.netTotal)}</strong>
          <span class="${n ? 'dup-later' : 'dup-first'}">${n ? gapText(madeAt(i) - madeAt(f)) : 'أول واحدة'}</span>
          <button type="button" class="btn btn-secondary dup-view" data-id="${esc(i.id)}">معاينة</button>
        </div>`).join('')}
      </section>`;
    }).join('') : '<div class="dup-empty">مفيش فواتير مكررة ✅</div>';
    const p = picked();
    q('#dupTotal').textContent = p.length ? `هيتمسح: ${p.length} فاتورة بإجمالي ${money(p.reduce((s, i) => s + (Number(i.netTotal) || 0), 0))}` : 'علّم على الفواتير اللي عاوز تمسحها';
    q('#dupDelete').disabled = !p.length;
  };

  const load = async () => {
    selected.clear();
    groups = findDuplicateGroups(await db.getAll('maintenance'));
    paint();
  };

  q('#dupClose').addEventListener('click', () => overlay.remove());
  q('#dupList').addEventListener('change', (e) => {
    const c = e.target.closest('.dup-check');
    if (!c) return;
    if (!c.checked) selected.delete(c.dataset.id);
    else if (canPick(groups[Number(c.dataset.g)], c.dataset.id)) selected.add(c.dataset.id);
    else toast.warning('لازم تفضل فاتورة واحدة على الأقل في كل مجموعة');
    paint();
  });
  q('#dupList').addEventListener('click', (e) => {
    const auto = e.target.closest('.dup-auto');
    if (auto) {
      const [first, ...rest] = groups[Number(auto.dataset.g)].items;
      selected.delete(first.id);
      rest.forEach(i => { if (debtCollected(i)) selected.delete(i.id); else selected.add(i.id); });
      if (rest.some(debtCollected)) toast.warning('فيه فاتورة اتحصّل عليها آجل، سبتها من غير علامة. راجعها بنفسك');
      paint();
      return;
    }
    const view = e.target.closest('.dup-view');
    if (view) {
      const inv = groups.flatMap(g => g.items).find(i => i.id === view.dataset.id);
      if (inv) invoiceService.previewInvoice(inv);
    }
  });

  q('#dupDelete').addEventListener('click', async () => {
    const list = picked();
    const btn = q('#dupDelete');
    if (!list.length || btn.disabled) return;
    btn.disabled = true;
    try {
      const total = money(list.reduce((s, i) => s + (Number(i.netTotal) || 0), 0));
      const ok = await modal.confirm({
        title: 'مسح الفواتير المكررة',
        message: `هيتمسح ${list.length} فاتورة بإجمالي ${total} من البرنامج والشيت وكل الأجهزة، والقطع اللي فيها هترجع المخزن:<br><strong dir="ltr">${list.map(i => esc(invoiceService.invNo(i))).join(' , ')}</strong>${list.some(debtCollected) ? '<br><strong>⚠️ فيهم فاتورة اتحصّل عليها آجل.</strong>' : ''}<br>المسح مش بيترجع. متأكد؟`,
        confirmText: 'أيوه، امسحهم',
        cancelText: 'لأ',
        type: 'danger'
      });
      if (!ok) return;

      // من غير نسخة احتياطية مفيش مسح
      if (localBackupService.isAvailable()) {
        try { await localBackupService.backupNow('manual'); } catch (e) {
          toast.error(`النسخة الاحتياطية فشلت، فمفيش حاجة اتمسحت: ${e.message}`);
          return;
        }
      }
      const done = [];
      try {
        for (const i of list) { await invoiceService.deleteInvoice(i.id); done.push(i.id); }
        toast.success(`اتمسح ${done.length} فاتورة مكررة`);
      } catch (e) {
        toast.error(`اتمسح ${done.length} من ${list.length}: ${e.message}`);
      }
      if (done.length) onDeleted?.(done);
      await load();
    } finally {
      btn.disabled = !picked().length;
    }
  });

  await load();
}
