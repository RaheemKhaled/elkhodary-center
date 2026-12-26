/**
 * إرسال الفاتورة PDF على واتساب العميل
 * - نص الرسالة بيكتبه المدير من الإعدادات، وبيتزامن بين الأجهزة.
 * - واتساب مش بيسمح لبرنامج تاني يرفق ملف لوحده: البرنامج بيفتح الشات بالرسالة وينسخ الملف، والمستخدم يلصقه (Ctrl+V) ويبعت.
 */

import { db } from '../db/indexeddb.js';

// محفوظة في مخزن الاقتراحات عشان تتزامن بين الأجهزة (الإعدادات محلية على كل جهاز)
const TEMPLATE_ID = 'SUG-waTemplate';
const TEMPLATE_KIND = 'waTemplate';
const DEFAULT_CENTER = 'مركز خالد الخضري لصيانة السيارات';

export const WA_FIELDS = ['اسم العميل', 'رقم الفاتورة', 'العربية', 'النمرة', 'التاريخ', 'الإجمالي', 'المدفوع', 'المتبقي', 'اسم المركز'];

// الفاتورة اللي الحاج سددها: العميل مش بيشوف فيها أي مبالغ (الأرقام بتفضل محفوظة للحسابات)
export const HAJ_PAID_TEXT = 'تم السداد بالكامل من قِبَل الحاج';

// رسالة المعاينة: العميل لازم يعرف إنها مش فاتورة نهائية وإن الشغل لسه مخلصش
const DRAFT_WA_TEMPLATE = `أهلاً أ/ {اسم العميل} 👋
مرفق معاينة مبدئية لحساب عربيتك {العربية} في {اسم المركز}.
العربية جاري الانتهاء من الشغل فيها، ودي مش الفاتورة النهائية.
الإجمالي المبدئي: {الإجمالي}`;

export const DEFAULT_WA_TEMPLATE = `أهلاً أ/ {اسم العميل} 👋
شكراً لزيارتك {اسم المركز}.
مرفق فاتورة رقم {رقم الفاتورة} لعربيتك {العربية}.
الإجمالي: {الإجمالي}`;

export const whatsappService = {
  async getTemplate() {
    return (await db.get('suggestions', TEMPLATE_ID))?.text || DEFAULT_WA_TEMPLATE;
  },

  async saveTemplate(text) {
    const t = String(text || '').trim();
    if (!t) throw new Error('اكتب نص الرسالة الأول');
    const existing = await db.get('suggestions', TEMPLATE_ID);
    await db.put('suggestions', { ...(existing || {}), id: TEMPLATE_ID, kind: TEMPLATE_KIND, text: t, useCount: 0, isDeleted: false });
  },

  fill(template, invoice, centerName) {
    const money = (n) => `${Number(n) || 0} ج.م`;
    const haj = Boolean(invoice.paidByHaj);
    const values = {
      'اسم العميل': invoice.customerName || '',
      'رقم الفاتورة': invoice.invoiceNo || invoice.id || '',
      'العربية': invoice.carInfo || '',
      'النمرة': invoice.plateFull || [invoice.plateLetters, invoice.plateNumbers].filter(Boolean).join(' '),
      'التاريخ': new Date(invoice.date || invoice.createdAt || Date.now()).toLocaleDateString('ar-EG'),
      'الإجمالي': haj ? HAJ_PAID_TEXT : money(invoice.netTotal),
      'المدفوع': haj ? HAJ_PAID_TEXT : money(invoice.totalPaid),
      'المتبقي': haj ? 'لا يوجد' : money(invoice.remainingBalance),
      'اسم المركز': centerName || DEFAULT_CENTER
    };
    return String(template).replace(/\{([^{}]+)\}/g, (all, key) => (key.trim() in values ? values[key.trim()] : all));
  },

  async buildMessage(invoice) {
    const [template, center] = await Promise.all([invoice.isDraft ? DRAFT_WA_TEMPLATE : this.getTemplate(), db.get('settings', 'centerName')]);
    return this.fill(template, invoice, center?.value);
  },

  // رقم دولي من غير + (مصر 20)، أو '' لو الرقم مش صالح
  phone(raw) {
    let p = String(raw || '').replace(/\D/g, '').replace(/^00/, '');
    if (/^01\d{9}$/.test(p)) p = '2' + p;
    else if (/^1\d{9}$/.test(p)) p = '20' + p;
    return p.length >= 11 && !p.startsWith('0') ? p : '';
  },

  url(invoice, text) {
    const phone = this.phone(invoice?.customerPhone);
    return phone ? `https://api.whatsapp.com/send?phone=${phone}&text=${encodeURIComponent(text)}` : null;
  }
};
