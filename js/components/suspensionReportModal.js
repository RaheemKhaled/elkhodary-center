/**
 * تقرير العفشة: اللي أمكن صيانته، واللي منفعش يتصلح
 * لو اتكتب بيظهر في صفحة لوحده قبل الفاتورة.
 */

import { mountBulletList } from './bulletList.js';

// onChange بتتنادى مع كل تعديل بـ { fixed: [], notFixed: [] }، أو null لو التقرير فاضي
export function showSuspensionReportModal(report, onChange) {
  const data = { fixed: [...(report?.fixed || [])], notFixed: [...(report?.notFixed || [])] };
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay active';
  overlay.id = 'suspensionReportModal';
  overlay.innerHTML = `
    <div class="modal-content sr-modal">
      <div class="sr-title">📋 تقرير العفشة <small>Enter = نقطة جديدة</small></div>
      <div class="sr-grid">
        <div class="sr-box sr-ok"><h3>✅ أمكن صيانته</h3><div id="srFixed"></div></div>
        <div class="sr-box sr-no"><h3>❌ لم يمكن صيانته</h3><div id="srNotFixed"></div></div>
      </div>
      <div class="sr-actions">
        <button type="button" class="bullet-del" id="srClear">مسح التقرير</button>
        <button type="button" class="btn btn-success" id="srDone">تمام</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const emit = () => onChange(data.fixed.length || data.notFixed.length ? { fixed: [...data.fixed], notFixed: [...data.notFixed] } : null);
  const fixed = mountBulletList(overlay.querySelector('#srFixed'), {
    items: data.fixed, listId: 'dlSuspension', placeholder: 'مثال: تغيير جلب المقصات', onChange: (l) => { data.fixed = l; emit(); }
  });
  const notFixed = mountBulletList(overlay.querySelector('#srNotFixed'), {
    items: data.notFixed, listId: 'dlSuspension', placeholder: 'مثال: مساعد خلفي يمين محتاج تغيير', onChange: (l) => { data.notFixed = l; emit(); }
  });
  overlay.querySelector('#srClear').addEventListener('click', () => {
    data.fixed = []; data.notFixed = [];
    fixed.set([]); notFixed.set([]);
    emit();
    fixed.focus();
  });
  overlay.querySelector('#srDone').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay) overlay.remove(); });
  fixed.focus();
  return overlay;
}
