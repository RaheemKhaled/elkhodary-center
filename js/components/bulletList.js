/**
 * كتابة بالنقط: كل نقطة في سطر لوحدها
 * - Enter: نقطة جديدة. Backspace في نقطة فاضية: بيمسحها. لصق كذا سطر: كل سطر نقطة.
 * - listId: قايمة اقتراحات (datalist) لكل نقطة.
 * النص بيتحفظ كسطور: نقطة واحدة = النص زي ما هو، وأكتر = كل سطر بيبدأ بـ "• ".
 */

export const parseBullets = (text) => String(text || '').split('\n').map(t => t.replace(/^\s*[•*-]\s*/, '').trim()).filter(Boolean);
export const bulletsToText = (items) => (items.length > 1 ? items.map(t => `• ${t}`).join('\n') : items[0] || '');

export function mountBulletList(host, { items = [], listId = '', placeholder = '', onChange = () => {} } = {}) {
  host.classList.add('bullet-list');
  host.innerHTML = '<div class="bullet-rows"></div><button type="button" class="bullet-add">+ نقطة جديدة</button>';
  const rows = host.querySelector('.bullet-rows');
  const inputs = () => [...rows.querySelectorAll('input')];
  const emit = () => onChange(inputs().map(i => i.value.trim()).filter(Boolean));
  // التذكرة بتتحفظ لوحدها مع حدث change
  const changed = () => { emit(); host.dispatchEvent(new Event('change', { bubbles: true })); };

  const addRow = (value = '', after = null) => {
    const row = document.createElement('div');
    row.className = 'bullet-row';
    row.innerHTML = '<span class="bullet-dot">•</span><input type="text" class="form-control" autocomplete="off"><button type="button" class="bullet-del" title="مسح النقطة" tabindex="-1">✕</button>';
    const input = row.querySelector('input');
    input.value = value;
    if (listId) input.setAttribute('list', listId);
    if (!rows.children.length) input.placeholder = placeholder;
    if (after) after.after(row); else rows.appendChild(row);

    const remove = () => {
      const all = inputs(), at = all.indexOf(input);
      if (all.length === 1) input.value = '';
      else { row.remove(); (all[at - 1] || all[at + 1]).focus(); }
      changed();
    };
    input.addEventListener('input', emit);
    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        if (input.value.trim()) addRow('', row).focus();
      } else if (e.key === 'Backspace' && !input.value && inputs().length > 1) {
        e.preventDefault();
        remove();
      }
    });
    input.addEventListener('paste', (e) => {
      const lines = parseBullets(e.clipboardData?.getData('text'));
      if (lines.length < 2) return;
      e.preventDefault();
      let last = row;
      if (!input.value.trim()) input.value = lines.shift();
      for (const t of lines) last = addRow(t, last).closest('.bullet-row');
      last.querySelector('input').focus();
      changed();
    });
    row.querySelector('.bullet-del').addEventListener('click', remove);
    return input;
  };

  const set = (list) => {
    rows.innerHTML = '';
    (list.length ? list : ['']).forEach(t => addRow(t));
  };
  host.querySelector('.bullet-add').addEventListener('click', () => {
    (inputs().find(i => !i.value.trim()) || addRow()).focus();
  });
  set(items);
  return { set, focus: () => inputs()[0]?.focus() };
}
