/**
 * خدمات إدارة الفواتير وعمليات الصيانة والحسابات المالية
 */

import { db } from '../db/indexeddb.js';
import { toast } from '../components/toast.js';
import { syncEngine } from '../sync/syncEngine.js';
import { financeService } from './financeService.js';
import { showCollectDebtModal } from '../components/financeModals.js';
import { modal } from '../components/modal.js';
import { showDuplicatesModal } from '../components/duplicatesModal.js';
import { authService } from './authService.js';
import { inventoryService } from './inventoryService.js';
import { customerService, SATISFACTION } from './customerService.js';
import { whatsappService, HAJ_PAID_TEXT } from './whatsappService.js';
import { fontService } from './fontService.js';
import { parseBullets } from '../components/bulletList.js';

// الكمية/سعر الوحدة/الإجمالي لكل بند في الفاتورة
// الخدمات اللي ليها عدد (ترصيص، كاوتش) بتطلع بعددها، والباقي (زوايا، عفشة، مخرطة...) بيطلع "-"
const svcQty = (s) => (Number(s.quantity) > 0 ? Number(s.quantity) : '-');
const svcUnit = (s) => (Number(s.quantity) > 0 ? (Number(s.unitPrice) || Math.round((Number(s.price) || 0) / Number(s.quantity))) : (Number(s.price) || 0));
const partQty = (p) => Number(p.quantity) || 1;
// إزالة أي إيموجي من الفاتورة
const stripEmoji = (html) => String(html).replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}\u{20E3}]/gu, '');
const partTotal = (p) => (Number(p.unitPrice) || 0) * partQty(p) || Number(p.totalPrice) || 0;

// رقم الفاتورة اللي بيظهر للعميل (الكود الداخلي id بيفضل زي ما هو عشان المزامنة)
const invNo = (inv) => (inv && (inv.invoiceNo || inv.id)) || '';

const escHtml = (v) => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// بعد قفل النافذة: جهّز خانة التليفون لو التذكرة فاضية
const focusEmptyTicket = () => {
  const el = document.querySelector('#cashierPhoneInput');
  if (el && !el.value && !document.querySelector('.modal-overlay.active')) el.focus();
};

export const invoiceService = {
  invNo,

  // رقم الفاتورة: تاريخ اليوم (يوم شهر سنة) + آخر رقمين من تليفون العميل
  // ولو نفس الرقم اتكرر في نفس اليوم (زيارة تانية أو عميل تاني آخر رقمين زيه) بياخد رقم ترتيب: -2، -3 ...
  async makeInvoiceNo(dateIso, phone) {
    const d = new Date(dateIso || Date.now());
    const pad = (n) => String(n).padStart(2, '0');
    const digits = String(phone || '').replace(/\D/g, '');
    const base = `${pad(d.getDate())}${pad(d.getMonth() + 1)}${String(d.getFullYear()).slice(-2)}-${digits.slice(-2) || '00'}`;
    const used = (await db.getAll('maintenance')).map(i => i.invoiceNo).filter(n => n === base || String(n || '').startsWith(base + '-'));
    if (!used.length) return base;
    const maxSeq = used.reduce((m, n) => Math.max(m, n === base ? 1 : Number(String(n).slice(base.length + 1)) || 1), 1);
    return `${base}-${maxSeq + 1}`;
  },

  // حساب المجموع والخصومات والمدفوعات بدقة
  calculateTotals({ services = [], parts = [], discountType = 'none', discountValue = 0, cash = 0, vodafone = 0, instapay = 0 }) {
    // 1. إجمالي الخدمات المنفذة مع إضافاتها
    let servicesTotal = 0;
    for (const s of services) {
      const basePrice = Number(s.price) || 0;
      const addonsTotal = (s.addons || []).reduce((sum, a) => sum + (Number(a.price) || 0), 0);
      const qty = Number(s.quantity) || 1;
      servicesTotal += (basePrice + addonsTotal) * qty;
    }

    // 2. إجمالي قطع الغيار
    let partsTotal = 0;
    for (const p of parts) {
      const unitPrice = Number(p.unitPrice) || 0;
      const qty = Number(p.quantity) || 1;
      partsTotal += unitPrice * qty;
    }

    // 3. المجموع قبل الخصم
    const subTotal = servicesTotal + partsTotal;

    // 4. حساب الخصم
    let discountAmount = 0;
    const numDiscountValue = Number(discountValue) || 0;
    if (discountType === 'fixed') {
      discountAmount = Math.min(subTotal, numDiscountValue);
    } else if (discountType === 'percentage') {
      discountAmount = Math.min(subTotal, (subTotal * numDiscountValue) / 100);
    }

    // 5. الإجمالي النهائي المطلوب
    const netTotal = Math.max(0, subTotal - discountAmount);

    // 6. طرق الدفع والمدفوع
    const cashAmount = Number(cash) || 0;
    const vodafoneCashAmount = Number(vodafone) || 0;
    const instaPayAmount = Number(instapay) || 0;
    const totalPaid = cashAmount + vodafoneCashAmount + instaPayAmount;

    // 7. المتبقي
    const remainingBalance = netTotal - totalPaid;

    // 8. تحذيرات الدفع
    let paymentWarning = null;
    if (totalPaid !== netTotal) {
      if (totalPaid < netTotal) {
        paymentWarning = `يوجد متبقي على العميل قدره ${remainingBalance.toFixed(2)} ج.م`;
      } else {
        paymentWarning = `المبلغ المدفوع أكبر من الإجمالي المطلوب بـ ${(totalPaid - netTotal).toFixed(2)} ج.م`;
      }
    }

    let paymentStatus = 'paid';
    if (totalPaid === 0 && netTotal > 0) paymentStatus = 'unpaid';
    else if (totalPaid < netTotal) paymentStatus = 'partial';

    return {
      servicesTotal,
      partsTotal,
      subTotal,
      discountType,
      discountValue: numDiscountValue,
      discountAmount,
      netTotal,
      cashAmount,
      vodafoneCashAmount,
      instaPayAmount,
      totalPaid,
      remainingBalance,
      paymentStatus,
      paymentWarning
    };
  },

  // حفظ وإنشاء فاتورة صيانة كاملة مع كل ارتباطاتها
  async createMaintenanceInvoice(wizardData) {
    const {
      customer,
      car,
      services,
      parts,
      problem,
      diagnosis,
      futureNeeds,
      followUp,
      workers,
      discountType,
      discountValue,
      cashAmount,
      vodafoneCashAmount,
      instaPayAmount
    } = wizardData;

    // 1. التأكد من حفظ أو تحديث العميل
    let savedCustomer;
    if (customer.id) {
      savedCustomer = await customerService.saveCustomer(customer);
    } else {
      savedCustomer = await customerService.saveCustomer(customer);
    }

    // 2. التأكد من حفظ أو تحديث السيارة
    let savedCar;
    const carToSave = {
      ...car,
      customerId: savedCustomer.id
    };
    if (car.id) {
      savedCar = await customerService.saveCar(carToSave);
    } else {
      savedCar = await customerService.saveCar(carToSave);
    }

    // 3. احتساب المجاميع
    const totals = this.calculateTotals({
      services,
      parts,
      discountType,
      discountValue,
      cash: cashAmount,
      vodafone: vodafoneCashAmount,
      instapay: instaPayAmount
    });

    const invoiceId = db.generateId('INV');
    const invoiceNo = await this.makeInvoiceNo(new Date().toISOString(), savedCustomer?.phone);

    // 4. إنشاء سجل الفاتورة
    const maintenanceRecord = {
      id: invoiceId,
      invoiceNo,
      customerId: savedCustomer.id,
      customerName: savedCustomer.name,
      customerPhone: savedCustomer.phone,
      carId: savedCar.id,
      carInfo: `${savedCar.brand || ''} ${savedCar.model || ''}`.trim(),
      plateFull: savedCar.plateFull,
      date: new Date().toISOString(),
      problem: problem || '',
      diagnosis: diagnosis || '',
      futureNeeds: futureNeeds || '',
      followUp: followUp || '',
      workers: Array.isArray(workers) ? workers : (workers ? [workers] : []),
      services: services || [],
      parts: parts || [],
      ...totals,
      createdAt: new Date().toISOString()
    };
    maintenanceRecord.payments = financeService.initialPayments(maintenanceRecord.date, totals.cashAmount, totals.vodafoneCashAmount, totals.instaPayAmount);

    await db.add('maintenance', maintenanceRecord);

    // 5. خصم قطع الغيار من المخزن وتسجيلها في جدول المبيعات
    if (parts && parts.length > 0) {
      for (const p of parts) {
        await inventoryService.recordPartSale({
          partId: p.id,
          quantity: p.quantity,
          unitPrice: p.unitPrice,
          customerId: savedCustomer.id,
          invoiceId: invoiceId,
          saleType: 'in_maintenance'
        });
      }
    }

    return maintenanceRecord;
  },

  // جلب الفواتير مع إمكانية البحث والفلترة حسب التاريخ
  async getInvoices({ limit = 100, query = '', period = 'all' } = {}) {
    const allInvoices = await db.getAll('maintenance');

    // ترتيب تنازلي: الأحدث أولاً دائماً
    allInvoices.sort((a, b) => new Date(b.date || b.createdAt || 0) - new Date(a.date || a.createdAt || 0));

    let filtered = allInvoices;

    // تصفية حسب الفترة
    if (period === 'today') {
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      const todayStartTs = todayStart.getTime();
      filtered = filtered.filter(inv => new Date(inv.date || inv.createdAt).getTime() >= todayStartTs);
    } else if (period === 'week') {
      const weekStart = Date.now() - 7 * 86400000;
      filtered = filtered.filter(inv => new Date(inv.date || inv.createdAt).getTime() >= weekStart);
    }

    // تصفية حسب نص البحث
    if (query && query.trim()) {
      const q = query.trim().toLowerCase();
      filtered = filtered.filter(inv => {
        return (
          (inv.id && inv.id.toLowerCase().includes(q)) ||
          (inv.invoiceNo && String(inv.invoiceNo).toLowerCase().includes(q)) ||
          (inv.customerName && inv.customerName.toLowerCase().includes(q)) ||
          (inv.customerPhone && inv.customerPhone.includes(q)) ||
          (inv.carInfo && inv.carInfo.toLowerCase().includes(q)) ||
          (inv.plateFull && inv.plateFull.includes(q)) ||
          (inv.plateLetters && inv.plateLetters.includes(q)) ||
          (inv.plateNumbers && inv.plateNumbers.includes(q))
        );
      });
    }

    return filtered.slice(0, limit);
  },

  // جلب فواتير اليوم
  async getTodayInvoices() {
    return this.getInvoices({ period: 'today', limit: 200 });
  },

  // جلب فاتورة بكودها
  async getInvoiceById(invoiceId) {
    if (!invoiceId) return null;
    return await db.get('maintenance', invoiceId);
  },

  // طباعة الفاتورة بالطريقة الأصلية الموثوقة 100% بدون فتح أي تبويبات بيضاء أو تهنيج
  async printInvoice(invoice, mode = 'standard') {
    // الفاتورة العادية: يختار PDF أو واتساب أو ورق
    if (mode !== 'thermal') return this.showDeliveryChoice(invoice);
    const printContainer = document.getElementById('printableInvoiceContainer');
    if (!printContainer) {
      console.warn('printableInvoiceContainer not found, calling window.print() directly');
      window.print();
      return;
    }

    // جلب بيانات المركز من الإعدادات
    const [centerNameSetting, centerPhoneSetting, centerAddressSetting] = await Promise.all([
      db.get('settings', 'centerName'),
      db.get('settings', 'centerPhone'),
      db.get('settings', 'centerAddress')
    ]);
    const centerName = centerNameSetting?.value || 'مركز خالد الخضري لصيانة السيارات';
    const centerPhone = centerPhoneSetting?.value || '';
    const centerAddress = centerAddressSetting?.value || '';

    printContainer.className = `printable-invoice-container ${mode === 'thermal' ? 'thermal-mode' : 'standard-mode'}`;

    if (mode === 'thermal') {
      printContainer.innerHTML = `
        <div class="thermal-header">
          <div class="thermal-title">${centerName}</div>
          <div class="thermal-subtitle">${centerAddress} ${centerPhone ? ' - ت: ' + centerPhone : ''}</div>
          <div style="font-size: 11px; margin-top: 3px; font-weight: bold;">إيصال صيانة وضبط زوايا وعفشة</div>
        </div>

        <div class="thermal-meta-row">
          <span>فاتورة: <strong>${invNo(invoice)}</strong></span>
          <span>التاريخ: ${new Date(invoice.date || invoice.createdAt).toLocaleDateString('ar-EG')}</span>
        </div>
        <div class="thermal-meta-row">
          <span>العميل: <strong>${invoice.customerName}</strong></span>
          <span>ت: ${invoice.customerPhone}</span>
        </div>

        <div class="thermal-plate-box">
          🚗 ${invoice.carInfo} | لوحة: [ ${invoice.plateFull || (invoice.plateLetters + ' ' + invoice.plateNumbers)} ]
        </div>

        <!-- بيانات الصيانة الفنية -->
        <div class="thermal-maintenance-box">
          ${invoice.problem ? `<div><strong>المشكلة:</strong> ${invoice.problem}</div>` : ''}
          ${invoice.suspensionNote ? `<div><strong>صيانة العفشة:</strong> ${invoice.suspensionNote}</div>` : ''}
          ${invoice.futureNeeds ? `<div><strong>توصية قادمة:</strong> ${invoice.futureNeeds}</div>` : ''}
          ${invoice.workers && invoice.workers.length ? `<div><strong>الفنيين:</strong> ${Array.isArray(invoice.workers) ? invoice.workers.join('، ') : invoice.workers}</div>` : ''}
        </div>

        <table class="thermal-table">
          <thead>
            <tr>
              <th>البيان (الخدمات والقطع)</th>
              <th>السعر</th>
            </tr>
          </thead>
          <tbody>
            ${(invoice.services || []).map(s => `
              <tr>
                <td>• ${s.name}${Number(s.quantity) > 0 ? ` ×${s.quantity}` : ''} ${s.customNote && !String(s.name).includes(s.customNote) ? `(${s.customNote})` : ''} ${s.addons?.length ? `(${s.addons.map(a => a.name).join('+')})` : ''}</td>
                <td>${s.price} ج.م</td>
              </tr>
            `).join('')}
            ${(invoice.parts || []).map(p => `
              <tr>
                <td>• ${p.name} (×${partQty(p)})</td>
                <td>${partTotal(p)} ج.م</td>
              </tr>
            `).join('')}
          </tbody>
        </table>

        <div class="thermal-totals-section">
          <div class="thermal-total-row">
            <span>المجموع:</span>
            <span>${invoice.subTotal} ج.م</span>
          </div>
          ${invoice.discountAmount > 0 ? `
            <div class="thermal-total-row">
              <span>الخصم:</span>
              <span>-${invoice.discountAmount} ج.م</span>
            </div>
          ` : ''}
          <div class="thermal-total-row grand-total">
            <span>الإجمالي الصافي:</span>
            <span>${invoice.netTotal} ج.م</span>
          </div>
          <div class="thermal-total-row">
            <span>المدفوع:</span>
            <span>${invoice.totalPaid} ج.م</span>
          </div>
          ${invoice.remainingBalance > 0 ? `
            <div class="thermal-total-row" style="font-weight: 900; color: #000;">
              <span>المتبقي (آجل):</span>
              <span>${invoice.remainingBalance} ج.م</span>
            </div>
          ` : ''}
        </div>

        <div class="thermal-footer">
          <div>الضمان ساري على ضبط الزوايا والترصيص لمدة 3 أيام</div>
          <div style="font-weight: bold; margin-top: 3px;">شكراً لثقتكم ونتمنى لكم قيادة آمنة 🔧</div>
        </div>
      `;
    } else {
      // Standard A4 layout مع إطار ثابت وهيدر وفوتر وبيانات الصيانة
      printContainer.innerHTML = `
        <div>
          <!-- الهيدر الثابت -->
          <div class="standard-header">
            <div>
              <h1 style="font-size: 24px; font-weight: 900; margin: 0 0 4px 0; color: #0F172A;">${centerName}</h1>
              <div style="font-size: 14px; color: #334155; font-weight: 700;">صيانة السيارات وضبط الزوايا والعفشة والمخرطة</div>
              <div style="font-size: 13px; color: #475569; margin-top: 3px;">📍 ${centerAddress} ${centerPhone ? ' | 📞 تليفون: ' + centerPhone : ''}</div>
            </div>
            <div style="text-align: left; display: flex; flex-direction: column; align-items: flex-end;">
              <div style="font-size: 17px; font-weight: 900; border: 2px solid #000; padding: 5px 14px; border-radius: 6px; display: inline-block; margin-bottom: 4px; background: #F8FAFC;">
                فاتورة رقم: ${invNo(invoice)}
              </div>
              <div style="font-size: 13px; font-weight: 600; color: #334155;">التاريخ: ${new Date(invoice.date || invoice.createdAt).toLocaleDateString('ar-EG', { year: 'numeric', month: 'long', day: 'numeric' })}</div>
              <div style="font-size: 12px; color: #64748B;">الوقت: ${new Date(invoice.date || invoice.createdAt).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })}</div>
            </div>
          </div>

          <!-- مربع بيانات العميل والسيارة -->
          <div class="standard-info-grid">
            <div>
              <div style="margin-bottom: 5px;"><strong>👤 اسم العميل:</strong> <span style="font-weight: 800; font-size: 15px;">${invoice.customerName}</span></div>
              <div><strong>📱 رقم التليفون:</strong> <span style="direction: ltr; display: inline-block; font-weight: 700; font-size: 14px;">${invoice.customerPhone}</span></div>
            </div>
            <div>
              <div style="margin-bottom: 5px;"><strong>🚘 موديل السيارة:</strong> <span style="font-weight: 700; font-size: 15px;">${invoice.carInfo}</span></div>
              <div style="display: flex; align-items: center; gap: 6px;">
                <strong>🚗 نمرة اللوحة:</strong> 
                <span style="border: 1.5px solid #000; padding: 2px 10px; border-radius: 4px; font-weight: 900; font-size: 15px; background: #FFF; letter-spacing: 1px;">
                  ${invoice.plateFull || (invoice.plateLetters + ' ' + invoice.plateNumbers)}
                </span>
              </div>
            </div>
          </div>

          <!-- مربع بيانات الصيانة الفنية قبل وبعد العمل -->
          <div class="standard-maintenance-section">
            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
              <div style="background: rgba(239,68,68,0.04); border: 1px solid #FECACA; padding: 6px 10px; border-radius: 4px;">
                <strong style="color: #991B1B; font-size: 13px;">⚠️ شكوى العميل / المشكلة المرصودة:</strong>
                <div style="font-size: 13px; font-weight: 700; margin-top: 2px; color: #1E293B;">${invoice.problem || 'فحص وضبط دوري'}</div>
              </div>
              <div style="background: rgba(59,130,246,0.04); border: 1px solid #BFDBFE; padding: 6px 10px; border-radius: 4px;">
                <strong style="color: #1E40AF; font-size: 13px;">💡 التوصية وميعاد الصيانة القادمة:</strong>
                <div style="font-size: 13px; font-weight: 700; margin-top: 2px; color: #1E293B;">${invoice.futureNeeds || 'متابعة الصيانة الدورية بعد 5000 كم'}</div>
              </div>
            </div>
            ${invoice.suspensionNote ? `
              <div style="margin-top: 6px; padding: 6px 10px; background: #FFFBEB; border: 1px solid #FDE68A; border-radius: 4px; font-size: 13px;">
                <strong style="color: #92400E;">🛠️ أعمال العفشة والمخرطة المنفذة:</strong> <span style="font-weight: 700; color: #1E293B;">${invoice.suspensionNote}</span>
              </div>
            ` : ''}
            ${invoice.workers && invoice.workers.length ? `
              <div style="margin-top: 6px; font-size: 12px; color: #475569; display: flex; align-items: center; gap: 6px;">
                <span>👷 <strong>الفنيين المنفذين للعمل:</strong></span>
                <span style="font-weight: 700; color: #0F172A;">${Array.isArray(invoice.workers) ? invoice.workers.join('، ') : invoice.workers}</span>
              </div>
            ` : ''}
          </div>

          <!-- جدول الخدمات وقطع الغيار -->
          <table class="standard-table">
            <thead>
              <tr>
                <th style="width: 5%; text-align: center;">م</th>
                <th style="width: 45%;">البيان / الخدمة / القطعة</th>
                <th style="width: 15%; text-align: center;">النوع</th>
                <th style="width: 10%; text-align: center;">الكمية</th>
                <th style="width: 12%; text-align: left;">سعر الوحدة</th>
                <th style="width: 13%; text-align: left;">الإجمالي</th>
              </tr>
            </thead>
            <tbody>
              ${(invoice.services || []).map((s, idx) => `
                <tr>
                  <td style="text-align: center; font-weight: 700;">${idx + 1}</td>
                  <td>
                    <strong>${s.name}</strong>
                    ${s.customNote && !String(s.name).includes(s.customNote) ? `<div style="font-size: 12px; color: #444;">• ${s.customNote}</div>` : ''}
                    ${s.addons?.length ? `<div style="font-size: 12px; color: #555;">(${s.addons.map(a => a.name).join(' + ')})</div>` : ''}
                  </td>
                  <td style="text-align: center;">خدمة مصنعية</td>
                  <td style="text-align: center;">${svcQty(s)}</td>
                  <td style="text-align: left;">${svcUnit(s)} ج.م</td>
                  <td style="text-align: left; font-weight: 700;">${s.price} ج.م</td>
                </tr>
              `).join('')}
              ${(invoice.parts || []).map((p, idx) => `
                <tr>
                  <td style="text-align: center; font-weight: 700;">${(invoice.services?.length || 0) + idx + 1}</td>
                  <td>
                    <strong>${p.name}</strong>
                    ${p.isCustom ? '<small style="color: #666;"> (صنف خارجي)</small>' : ''}
                  </td>
                  <td style="text-align: center;">قطع غيار</td>
                  <td style="text-align: center;">${partQty(p)}</td>
                  <td style="text-align: left;">${p.unitPrice} ج.م</td>
                  <td style="text-align: left; font-weight: 700;">${partTotal(p)} ج.م</td>
                </tr>
              `).join('')}
            </tbody>
          </table>

          <!-- ملخص الحساب النهائي وشروط الضمان -->
          <div style="display: flex; justify-content: space-between; gap: 16px; margin-top: 12px;">
            <div style="width: 52%; border: 1.5px solid #000; padding: 10px 14px; border-radius: 6px; font-size: 12px; background: #FAFAFA; display: flex; flex-direction: column; justify-content: space-between;">
              <div>
                <div style="font-weight: 900; margin-bottom: 6px; font-size: 13px; color: #0F172A; border-bottom: 1px dashed #CBD5E1; padding-bottom: 4px;">
                  📌 شروط الضمان والملاحظات الهامة:
                </div>
                <div style="line-height: 1.6; color: #334155;">
                  <div>• الضمان ساري على أعمال ضبط الزوايا والترصيص لمدة <strong>3 أيام</strong> من تاريخ الفاتورة.</div>
                  <div>• يرجى الاحتفاظ بالفاتورة الأصلية عند أي مراجعة أو فحص بالمركز.</div>
                  <div>• قطع الغيار المباعة تخضع لضمان الشركة المصنعة أو الوكيل.</div>
                  <div>• المركز غير مسؤول عن أي أعطال ناتجة عن سوء الاستخدام أو الحوادث.</div>
                </div>
              </div>
              <div style="margin-top: 10px; display: flex; justify-content: space-between; align-items: flex-end; padding-top: 6px; border-top: 1px solid #E2E8F0;">
                <span style="font-size: 12px; color: #475569;">الختم المعتمد للمركز:</span>
                <div style="width: 80px; height: 40px; border: 1.5px dashed #94A3B8; border-radius: 4px; display: flex; align-items: center; justify-content: center; font-size: 11px; color: #94A3B8;">(الختم هنا)</div>
              </div>
            </div>

            <div style="width: 44%; font-size: 13px; border: 1.5px solid #000; padding: 10px 14px; border-radius: 6px; background: #FFFFFF; display: flex; flex-direction: column; justify-content: space-between;">
              <div>
                <div style="display: flex; justify-content: space-between; padding: 4px 0; border-bottom: 1px solid #E2E8F0;">
                  <span>إجمالي الخدمات والقطع:</span>
                  <strong>${invoice.subTotal} ج.م</strong>
                </div>
                ${invoice.discountAmount > 0 ? `
                  <div style="display: flex; justify-content: space-between; padding: 4px 0; border-bottom: 1px solid #E2E8F0; color: #DC2626;">
                    <span>الخصم الممنوح:</span>
                    <strong>-${invoice.discountAmount} ج.م</strong>
                  </div>
                ` : ''}
                <div style="display: flex; justify-content: space-between; padding: 8px 0; border-top: 2px solid #000; border-bottom: 2px solid #000; font-size: 18px; font-weight: 900; background: #F1F5F9; margin: 6px 0; padding-left: 6px; padding-right: 6px; border-radius: 4px;">
                  <span>الإجمالي النهائي المطلوب:</span>
                  <span style="color: #0F172A;">${invoice.netTotal} ج.م</span>
                </div>
                <div style="display: flex; justify-content: space-between; padding: 4px 0; color: #047857;">
                  <span>المبلغ المدفوع:</span>
                  <strong>${invoice.totalPaid} ج.م</strong>
                </div>
              </div>
              ${invoice.remainingBalance > 0 ? `
                <div style="display: flex; justify-content: space-between; padding: 6px 8px; font-size: 14px; font-weight: 900; color: #B91C1C; background: #FEF2F2; border: 1px solid #FCA5A5; border-radius: 4px; margin-top: 4px;">
                  <span>المتبقي (آجل):</span>
                  <span>${invoice.remainingBalance} ج.م</span>
                </div>
              ` : `
                <div style="text-align: center; padding: 4px 0; color: #059669; font-weight: 800; font-size: 13px; background: #ECFDF5; border-radius: 4px; margin-top: 4px;">
                  ✅ تم السداد بالكامل
                </div>
              `}
            </div>
          </div>
        </div>

        <!-- الفوتر الثابت -->
        <div class="standard-footer">
          <div>توقيع العميل المستلم: .......................................</div>
          <div style="font-weight: 900; font-size: 13px; color: #0F172A;">نتمنى لكم دائماً قيادة آمنة وسلامة مستمرة 🚗🔧</div>
          <div>توقيع الإدارة / الختم: .......................................</div>
        </div>
      `;
    }

    printContainer.innerHTML = stripEmoji(printContainer.innerHTML);
    setTimeout(() => {
      window.print();
    }, 150);
  },

  // فتح شات العميل بالرسالة ونسخ ملف الفاتورة PDF عشان يتلصق في الشات (Ctrl+V)
  async sendWhatsApp(invoice) {
    const stored = (await db.get('maintenance', invoice.id)) || invoice;
    const phone = whatsappService.phone(stored.customerPhone);
    if (!phone) { toast.error('رقم تليفون العميل مش صحيح، مينفعش نبعتله على واتساب'); return false; }
    const text = await whatsappService.buildMessage(stored);
    if (!this.isDesktop()) {
      window.open(whatsappService.url(stored, text), 'WhatsAppTab');
      toast.info('الرسالة جاهزة. إرفاق ملف الـ PDF متاح في برنامج الكمبيوتر بس');
      return true;
    }
    try {
      const { filePath } = await this.saveInvoicePdf(stored, { open: false });
      await window.desktopAPI.sendWhatsApp({ filePath, phone, text });
      this.showWhatsAppSteps(stored, text, filePath);
      return true;
    } catch (err) {
      console.error('whatsapp:', err);
      toast.error(`تعذر تجهيز الفاتورة للواتساب: ${err.message}`);
      return false;
    }
  },

  // خطوات اللصق والإرسال بعد فتح الواتساب
  showWhatsAppSteps(invoice, text, filePath) {
    document.querySelector('#waStepsModal')?.remove();
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.id = 'waStepsModal';
    overlay.style.zIndex = '4100';
    overlay.innerHTML = `
      <div class="modal-content delivery-box">
        <div class="delivery-title">الواتساب اتفتح على ${escHtml(invoice.customerName)}</div>
        <ol class="wa-steps">
          <li>دوس على خانة الكتابة في الشات</li>
          <li>دوس <span dir="ltr"><kbd>Ctrl</kbd> + <kbd>V</kbd></span> عشان ملف الفاتورة ينزل</li>
          <li>اتأكد من الرسالة ودوس <kbd>Enter</kbd></li>
        </ol>
        <div class="delivery-actions">
          <button type="button" class="btn btn-secondary" id="waCopyFile">نسخ الملف تاني</button>
          <button type="button" class="btn btn-secondary" id="waCopyText">نسخ الرسالة</button>
          <button type="button" class="btn btn-success" id="waDone">تمام</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    overlay.querySelector('#waDone').addEventListener('click', () => { overlay.remove(); focusEmptyTicket(); });
    overlay.querySelector('#waCopyText').addEventListener('click', async () => {
      try { await window.desktopAPI.copyText(text); toast.success('الرسالة اتنسخت، الصقها في الشات'); } catch (e) { toast.error(e.message); }
    });
    overlay.querySelector('#waCopyFile').addEventListener('click', async () => {
      try { await window.desktopAPI.copyFile(filePath); toast.success('ملف الفاتورة اتنسخ، الصقه في الشات'); } catch (e) { toast.error(e.message); }
    });
  },

  // اختيار: فتح PDF، أو إرسال واتساب، أو طباعة على ورق
  async showDeliveryChoice(invoice, { justSaved = false } = {}) {
    const inv = (await db.get('maintenance', invoice.id)) || invoice;
    const message = await whatsappService.buildMessage(inv);
    const phoneOk = Boolean(whatsappService.phone(inv.customerPhone));
    document.querySelector('#deliveryChoiceModal')?.remove();
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.id = 'deliveryChoiceModal';
    overlay.style.zIndex = '4000';
    overlay.innerHTML = `
      <div class="modal-content delivery-box">
        <div class="delivery-title">الفاتورة <span dir="ltr">${escHtml(invNo(inv))}</span>${justSaved ? ' اتحفظت' : ''}</div>
        <div class="delivery-sub">${escHtml(inv.customerName)} · ${inv.paidByHaj ? HAJ_PAID_TEXT : `${Number(inv.netTotal) || 0} ج.م`} · عاوز تعمل بيها إيه؟</div>
        <div class="delivery-grid">
          <button type="button" class="btn btn-primary delivery-big" id="dlvPdf"><span>📄 فتح PDF</span><small>تتفرج عليها أو تطبعها</small></button>
          <button type="button" class="btn delivery-big delivery-wa" id="dlvWa" ${phoneOk ? '' : 'disabled'}><span>💬 إرسال واتساب</span><small>${phoneOk ? `الفاتورة PDF لرقم <span dir="ltr">${escHtml(inv.customerPhone)}</span>` : 'رقم العميل مش صحيح'}</small></button>
        </div>
        <div class="delivery-label">الرسالة اللي هتتبعت مع الملف:</div>
        <div class="delivery-msg">${escHtml(message)}</div>
        <div class="delivery-actions">
          <button type="button" class="btn btn-secondary" id="dlvPaper">🖨️ طباعة على ورق</button>
          <button type="button" class="btn btn-secondary" id="dlvClose">إغلاق</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const close = () => { overlay.remove(); focusEmptyTicket(); };
    const on = (id, fn) => overlay.querySelector(id).addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      if (btn.disabled) return;
      btn.disabled = true;
      try { if ((await fn()) !== false) close(); } finally { btn.disabled = false; }
    });
    on('#dlvPdf', () => this.openInvoicePdf(inv).then(() => true));
    on('#dlvWa', () => this.sendWhatsApp(inv));
    on('#dlvPaper', () => this.printStandardInvoice(inv).then(() => true));
    overlay.querySelector('#dlvClose').addEventListener('click', close);
    overlay.querySelector('#dlvPdf').focus();
    return overlay;
  },

  // فتح الفاتورة بشكل نظيف وواضح في تبويب جديد بدون تشغيل نافذة الطباعة المزعجة تلقائياً
  // لكي تظهر كـ صفحة PDF إلكترونية يسهل على العميل تصويرها بكاميرا الموبايل فوراً أو مراجعتها
  // مع دعم التبويب المفتوح مسبقاً (targetWindow) لتجاوز حظر النوافذ المنبثقة بشكل قاطع
  async openInvoiceDigitalView(invoice, mode = 'standard', targetWindow = null) {
    const [centerNameSetting, centerPhoneSetting, centerAddressSetting] = await Promise.all([
      db.get('settings', 'centerName'),
      db.get('settings', 'centerPhone'),
      db.get('settings', 'centerAddress')
    ]);

    const meta = {
      centerName: centerNameSetting?.value || 'مركز خالد الخضري لصيانة السيارات',
      centerPhone: centerPhoneSetting?.value || '',
      centerAddress: centerAddressSetting?.value || '',
      waUrl: whatsappService.url(invoice, await whatsappService.buildMessage(invoice))
    };

    const invoiceHtml = this.buildInvoiceHtml(invoice, mode, meta);

    // 1. محاولة استخدام النافذة المجهزة مسبقاً في حدث النقر
    let win = targetWindow;
    if (!win || win.closed) {
      try {
        win = window.open('', '_blank');
      } catch (e) {
        console.warn('Direct window.open failed:', e);
      }
    }

    if (win && !win.closed) {
      try {
        win.document.open();
        win.document.write(invoiceHtml);
        win.document.close();
        try { win.focus(); } catch (e) {}
        return win;
      } catch (err) {
        console.warn('Error writing to target window:', err);
      }
    }

    // 2. حل احتياطي فوري إذا كان المتصفح يطبق حظراً صارماً: فتح عبر Blob URL
    try {
      const blob = new Blob([invoiceHtml], { type: 'text/html;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        document.body.removeChild(a);
        URL.revokeObjectURL(blobUrl);
      }, 10000);
    } catch (e) {
      console.warn('Fallback link open failed:', e);
    }
  },

  // هل البرنامج شغال كنسخة سطح مكتب (Electron) تقدر تحفظ ملفات على الجهاز؟
  isDesktop() {
    return Boolean(window.desktopAPI && window.desktopAPI.isDesktop);
  },

  // لوجوهات المركز كـ data URL عشان تظهر في الـ PDF والطباعة والمعاينة
  async getLogos() {
    if (this._logos) return this._logos;
    const toDataUrl = async (url) => {
      try {
        const blob = await (await fetch(url)).blob();
        return await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => res(''); r.readAsDataURL(blob); });
      } catch (e) { return ''; }
    };
    const khodary = await toDataUrl('./icons/logo-khodary.png');
    this._logos = { khodary };
    return this._logos;
  },

  async getCenterMeta(invoice) {
    const [centerNameSetting, centerPhoneSetting, centerAddressSetting] = await Promise.all([
      db.get('settings', 'centerName'),
      db.get('settings', 'centerPhone'),
      db.get('settings', 'centerAddress')
    ]);
    return {
      centerName: centerNameSetting?.value || 'مركز خالد الخضري لصيانة السيارات',
      centerPhone: centerPhoneSetting?.value || '',
      centerAddress: centerAddressSetting?.value || '',
      centerServices: 'ضبط زوايا - ترصيص - عفشة',
      logos: await this.getLogos(),
      waUrl: whatsappService.url(invoice, await whatsappService.buildMessage(invoice))
    };
  },

  // حفظ الفاتورة PDF في فولدر الأسبوع على الجهاز (نسخة الديسكتوب) وفتحها تلقائياً
  // ملف واحد في المرة: لو الفاتورة لسه بتتحفظ في الخلفية، الطلب التاني بيستناها
  saveInvoicePdf(invoice, opts) {
    const job = (this._pdfQueue || Promise.resolve()).then(() => this._saveInvoicePdf(invoice, opts));
    this._pdfQueue = job.catch(() => {});
    return job;
  },

  async _saveInvoicePdf(invoice, { open = true } = {}) {
    const meta = await this.getCenterMeta(invoice);
    const html = this.buildInvoiceHtml(invoice, 'standard', meta);
    const res = await window.desktopAPI.saveInvoicePdf({
      html,
      invoiceId: invoice.isDraft ? `معاينة - ${invoice.customerName} - ${invoice.customerPhone}` : invNo(invoice),
      date: invoice.date || invoice.createdAt,
      open
    });
    if (res && res.filePath) {
      // تسجيل مسار الملف مع الفاتورة محلياً (بدون رفع إضافي للشيت)
      const stored = await db.get('maintenance', invoice.id);
      if (stored) await db.put('maintenance', { ...stored, pdfPath: res.filePath }, false);
      invoice.pdfPath = res.filePath;
    }
    return res;
  },

  // بعد حفظ فاتورة جديدة: الـ PDF بيتحفظ في فولدر الأسبوع، والمستخدم يختار يفتحه أو يبعته واتساب
  async deliverNewInvoice(invoice) {
    // الـ PDF في الخلفية: الاختيار بيظهر فوراً من غير انتظار
    if (this.isDesktop()) {
      this.saveInvoicePdf(invoice, { open: false }).catch((err) => {
        console.error('PDF save failed:', err);
        toast.error(`تعذر حفظ ملف PDF: ${err.message}`);
      });
    }
    return this.showDeliveryChoice(invoice, { justSaved: true });
  },

  // فتح PDF فاتورة قديمة: لو الملف موجود يفتح، لو مش موجود يتعمل من جديد
  // فتح PDF أي فاتورة: بيتعمل من جديد كل مرة من آخر بيانات (لو اتسدد آجل بيظهر بحالته الجديدة)
  async openInvoicePdf(invoice) {
    if (!this.isDesktop()) return this.openInvoiceDigitalView(invoice, 'standard');
    const stored = (await db.get('maintenance', invoice.id)) || invoice;
    try {
      await this.saveInvoicePdf(stored, { open: true });
    } catch (err) {
      toast.error(`تعذر فتح ملف PDF: ${err.message}`);
      return this.openInvoiceDigitalView(stored, 'standard');
    }
  },

  // معاينة الفاتورة على الشاشة قبل التأكيد (بدون حفظ) أو لأي فاتورة محفوظة
  async previewInvoice(invoice, { draft = false, actions = [] } = {}) {
    const meta = await this.getCenterMeta(invoice);
    let html = this.buildInvoiceHtml(invoice, 'standard', meta);
    // في المعاينة بنشيل شريط أزرار الفاتورة (علامة "معاينة" جزء من الفاتورة نفسها عشان تظهر في الطباعة والـ PDF)
    const extraCss = `<style>.toolbar{display:none !important}</style>`;
    html = html.replace('</head>', extraCss + '</head>');

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.style.zIndex = '3000';
    overlay.innerHTML = `
      <div style="width:min(980px,96vw);height:94vh;display:flex;flex-direction:column;background:var(--bg-surface);border:1px solid var(--border-color);border-radius:14px;overflow:hidden;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid var(--border-color);flex-wrap:wrap;">
          <div style="font-size:18px;font-weight:900;color:#fff;">${draft ? '👁️ معاينة الفاتورة (لسه متأكدتش)' : `📄 فاتورة ${invNo(invoice)}`}</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            ${actions.map((a, i) => `<button type="button" class="btn ${a.className || 'btn-secondary'} pv-action" data-i="${i}" style="min-height:40px;font-weight:800;">${a.label}</button>`).join('')}
            <button type="button" class="btn btn-secondary" id="pvClose" style="min-height:40px;font-weight:800;">✕ إغلاق</button>
          </div>
        </div>
        <iframe id="pvFrame" style="flex:1;width:100%;border:0;background:#E2E8F0;"></iframe>
      </div>`;
    document.body.appendChild(overlay);
    overlay.querySelector('#pvFrame').srcdoc = html;
    const close = () => overlay.remove();
    overlay.querySelector('#pvClose').addEventListener('click', close);
    overlay.querySelectorAll('.pv-action').forEach(b => b.addEventListener('click', async () => {
      const a = actions[Number(b.dataset.i)];
      if (b.disabled) return;
      if (a.closeFirst !== false) close();
      b.disabled = true;
      try { await a.onClick(); } finally { b.disabled = false; }
    }));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
    return overlay;
  },

  // بعد تحصيل آجل: نحدّث ملف الـ PDF بالحالة الجديدة ونعرض فتح/طباعة
  async afterDebtCollected(updated) {
    if (this.isDesktop()) {
      try { await this.saveInvoicePdf(updated, { open: false }); } catch (e) { console.warn('pdf refresh:', e); }
    }
    return this.previewInvoice(updated, {
      actions: [
        { label: '🖨️ طباعة', className: 'btn-primary', onClick: () => this.printInvoice(updated, 'standard') },
        { label: '📄 فتح PDF', className: 'btn-success', onClick: () => this.openInvoicePdf(updated) },
        { label: '📱 واتساب', onClick: () => this.sendWhatsApp(updated), closeFirst: false }
      ]
    });
  },

  // تصميم الفاتورة الموحد (فتح PDF + الطباعة): هيدر وفوتر ثابتين في كل صفحة، جدول بكورنرات مدورة،
  // نمرة مصرية، تفاصيل طرق الدفع، ومن غير توقيعات ولا إيموجي
  buildInvoiceHtml(invoice, mode = 'standard', meta = {}) {
    if (mode === 'thermal') return this.buildInvoiceHtmlLegacy(invoice, mode, meta);

    const esc = (v) => String(v ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const money = (n) => `${(Number(n) || 0).toLocaleString('ar-EG')} ج.م`;
    const d = new Date(invoice.date || invoice.createdAt);
    const dateText = d.toLocaleDateString('ar-EG', { year: 'numeric', month: 'long', day: 'numeric' });
    const timeText = d.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' });
    const services = invoice.services || [];
    const parts = invoice.parts || [];
    const subTotal = Number(invoice.subTotal) || services.reduce((s, x) => s + (Number(x.price) || 0), 0) + parts.reduce((s, p) => s + partTotal(p), 0);
    const discount = Number(invoice.discountAmount) || 0;
    const net = Number(invoice.netTotal) || Math.max(0, subTotal - discount);
    const cash = Number(invoice.cashAmount) || 0;
    const voda = Number(invoice.vodafoneCashAmount) || 0;
    const insta = Number(invoice.instaPayAmount) || 0;
    const paid = Number(invoice.totalPaid) || (cash + voda + insta);
    const remaining = Number(invoice.remainingBalance) || Math.max(0, net - paid);
    const payments = Array.isArray(invoice.payments) ? invoice.payments : [];
    const hasPlate = (invoice.plateLetters || invoice.plateNumbers);
    const workers = Array.isArray(invoice.workers) ? invoice.workers.join('، ') : (invoice.workers || '');
    const haj = Boolean(invoice.paidByHaj); // الحاج سدد: الفاتورة من غير أي أسعار
    const draft = Boolean(invoice.isDraft); // معاينة قبل التأكيد: مش فاتورة نهائية
    // في المعاينة مبنكتبش إن الفلوس اتدفعت، إلا لو فيه عربون مكتوب
    const showPay = !draft || (paid > 0 && remaining > 0);
    const statusText = draft ? 'حساب مبدئي — لسه متأكدش' : remaining > 0 ? (paid > 0 ? 'مدفوع جزئياً' : 'آجل') : 'مدفوعة بالكامل';
    const statusClass = draft ? 'st-draft' : remaining > 0 ? 'st-due' : 'st-paid';
    const centerName = meta.centerName || 'مركز خالد الخضري لصيانة السيارات';
    const centerServices = meta.centerServices || 'ضبط زوايا - ترصيص - عفشة';

    const rows = [
      ...services.map(s => ({
        name: esc(s.name) + (s.customNote && !String(s.name).includes(s.customNote) ? `<div class="sub">${esc(s.customNote)}</div>` : '') +
          (s.addons?.length ? `<div class="sub">${esc(s.addons.map(a => a.name).join(' + '))}</div>` : ''),
        type: '<span class="tag s">مصنعية</span>', qty: svcQty(s), unit: money(svcUnit(s)), total: money(s.price)
      })),
      ...parts.map(p => ({ name: esc(p.name), type: '<span class="tag p">قطع غيار</span>', qty: partQty(p), unit: money(p.unitPrice), total: money(partTotal(p)) }))
    ];

    // الهيدر: بيتكرر في كل صفحة
    const header = `
      <div class="band"></div>
      <div class="hdr">
        <div class="brand">
          ${meta.logos?.khodary ? `<img src="${meta.logos.khodary}" alt="">` : ''}
          <div class="name">${meta.logos?.khodary ? '' : `${esc(centerName)} — `}<span>${esc(centerServices)}</span></div>
        </div>
        <div class="inv">
          <div class="t">${draft ? 'معاينة فاتورة' : 'فاتورة صيانة'}</div>
          ${draft ? '<div class="n">غير نهائية</div>' : `<div class="n" dir="ltr">${esc(invNo(invoice))}</div>`}
          <div class="d">${dateText} — ${timeText}</div>
        </div>
      </div>
      ${(meta.centerAddress || meta.centerPhone) ? `<div class="contact"><span>${esc(meta.centerAddress || '')}</span><span dir="ltr">${esc(meta.centerPhone || '')}</span></div>` : ''}`;

    const footer = `
      <div class="ftr-in"><span>شكراً لثقتكم — نتمنى لكم قيادة آمنة</span><span>${esc(centerName)}${meta.centerPhone ? ` | <span dir="ltr">${esc(meta.centerPhone)}</span>` : ''}</span></div>
      <div class="band2"></div>`;

    const draftNote = draft ? `<div class="draft-note"><b>معاينة فقط — مش فاتورة نهائية</b><span>العربية جاري الانتهاء من الشغل فيها، و${haj ? 'البنود' : 'البنود والأسعار'} ممكن تتغير لحد التسليم.</span></div>` : '';
    const customerStrip = `
      <div class="strip">
        <div class="cell"><div class="l">العميل</div><div class="v">${esc(invoice.customerName)}</div></div>
        <div class="cell"><div class="l">التليفون</div><div class="v" dir="ltr" style="text-align:right">${esc(invoice.customerPhone)}</div></div>
        <div class="cell"><div class="l">السيارة</div><div class="v">${esc(invoice.carInfo || '-')}</div></div>
        <div class="cell"><div class="l">النمرة</div>
          ${hasPlate ? `<div class="plate"><div class="top"><span>مصر</span><span>EGYPT</span></div><div class="body"><span>${esc(invoice.plateLetters || '')}</span><span class="sep"></span><span dir="ltr">${esc(invoice.plateNumbers || '')}</span></div></div>` : '<div class="v">-</div>'}
        </div>
      </div>`;

    // تقرير العفشة: صفحة لوحده قبل الفاتورة (لو اتكتب)
    const fixed = invoice.suspensionReport?.fixed || [], notFixed = invoice.suspensionReport?.notFixed || [];
    const bullets = (items) => `<ul class="bul">${items.map(t => `<li>${esc(t)}</li>`).join('')}</ul>`;
    const reportPage = (fixed.length || notFixed.length) ? `
      ${draftNote}
      <h2 class="rep-title">تقرير حالة العفشة</h2>
      ${customerStrip}
      ${fixed.length ? `<div class="rep-box ok"><h3>أمكن صيانته (${fixed.length})</h3>${bullets(fixed)}</div>` : ''}
      ${notFixed.length ? `<div class="rep-box no"><h3>لم يمكن صيانته (${notFixed.length})</h3>${bullets(notFixed)}</div>` : ''}` : '';

    const recs = parseBullets(invoice.futureNeeds);
    const body = `
      ${draftNote}
      ${customerStrip}

      ${(invoice.problem || workers) ? `
      <div class="chips">
        ${invoice.problem ? `<div class="chip"><b>الشكوى:</b> ${esc(invoice.problem)}</div>` : ''}
        ${workers ? `<div class="chip"><b>الفنيين:</b> ${esc(workers)}</div>` : ''}
      </div>` : ''}
      ${recs.length ? `<div class="recs"><h4>التوصيات والصيانة القادمة</h4>${bullets(recs)}</div>` : ''}

      <table class="items">
        <thead><tr><th class="c" style="width:7%">م</th><th>البيان</th><th class="c" style="width:13%">النوع</th><th class="c" style="width:10%">الكمية</th>${haj ? '' : '<th class="num" style="width:15%">سعر الوحدة</th><th class="num" style="width:15%">الإجمالي</th>'}</tr></thead>
        <tbody>
          ${rows.map((r, i) => `<tr><td class="c">${i + 1}</td><td>${r.name}</td><td class="c">${r.type}</td><td class="c">${r.qty}</td>${haj ? '' : `<td class="num">${r.unit}</td><td class="num">${r.total}</td>`}</tr>`).join('')}
        </tbody>
      </table>

      ${haj ? `<div class="haj-paid">${HAJ_PAID_TEXT}</div>` : `
      <div class="bottom"${showPay ? '' : ' style="grid-template-columns: 1fr;"'}>
        ${showPay ? `<div class="box">
          <h4>طرق الدفع</h4>
          <div class="row"><span>نقدي (كاش)</span><b>${money(cash)}</b></div>
          <div class="row"><span>فودافون كاش</span><b>${money(voda)}</b></div>
          <div class="row"><span>إنستا باي</span><b>${money(insta)}</b></div>
          <div class="row total"><span>إجمالي المدفوع</span><b>${money(paid)}</b></div>
          ${remaining > 0 ? `<div class="row"><span>المتبقي (آجل)</span><b class="due">${money(remaining)}</b></div>` : ''}
          ${payments.length > 1 ? `<div class="pay-hist">${payments.map(p => `<div>${new Date(p.date).toLocaleDateString('ar-EG')}: ${money((Number(p.cash) || 0) + (Number(p.vodafone) || 0) + (Number(p.insta) || 0))}${p.note ? ` (${esc(p.note)})` : ''}</div>`).join('')}</div>` : ''}
        </div>` : ''}
        <div class="box">
          <div class="row"><span>إجمالي الخدمات والقطع</span><b>${money(subTotal)}</b></div>
          ${discount > 0 ? `<div class="row"><span>الخصم</span><b>- ${money(discount)}</b></div>` : ''}
          <div class="net"><span>${draft ? 'الإجمالي المبدئي' : 'الصافي المطلوب'}</span><b>${money(net)}</b></div>
          <div class="status ${statusClass}">${statusText}</div>
        </div>
      </div>`}

      ${draft ? '' : `<div class="warranty">
        <b>شروط الضمان:</b> الضمان ساري على أعمال ضبط الزوايا والترصيص لمدة 3 أيام من تاريخ الفاتورة.
        قطع الغيار تخضع لضمان الشركة المصنعة أو الوكيل. يرجى الاحتفاظ بالفاتورة عند أي مراجعة.
      </div>`}`;

    const html = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${draft ? 'معاينة فاتورة' : `فاتورة ${esc(invNo(invoice))}`} - ${esc(invoice.customerName)}</title>
<style>
  ${fontService.css()}
  :root { --navy: #3654A5; --blue: #3654A5; --amber: #FFB423; --sky: #F2F9FB; --line: #D5DFEE; --muted: #5B6B80; --green: #047857; --red: #B91C1C; }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { background: #E2E8F0; }
  body { font-family: 'Cairo', 'Segoe UI', Tahoma, Arial, sans-serif; color: #0F172A; direction: rtl; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .toolbar { position: sticky; top: 0; z-index: 10; background: var(--navy); display: flex; gap: 10px; justify-content: center; padding: 10px; }
  .toolbar button, .toolbar a { font-family: inherit; font-size: 15px; font-weight: 800; border: 0; border-radius: 8px; padding: 9px 18px; cursor: pointer; text-decoration: none; color: #fff; background: var(--blue); }
  .toolbar .wa { background: #059669; } .toolbar .close { background: #475569; }
  .sheet { width: 210mm; min-height: 297mm; margin: 14px auto; background: #fff; box-shadow: 0 10px 30px rgba(15,42,74,0.18); position: relative; }
  .page { width: 100%; border-collapse: collapse; }
  .page > thead td, .page > tfoot td, .page > tbody > tr > td { padding: 0; }
  .pad { padding: 0 12mm; }

  .band { height: 6mm; background: linear-gradient(100deg, var(--amber) 0 22%, var(--blue) 22%); }
  .hdr { display: flex; justify-content: space-between; align-items: center; gap: 10mm; padding: 6mm 12mm 0; }
  .brand { display: flex; flex-direction: column; gap: 2mm; min-width: 0; }
  .brand img { height: 25mm; width: auto; align-self: flex-start; }
  .brand .name { font-size: 15px; font-weight: 900; color: var(--navy); }
  .brand .name span { color: var(--blue); font-weight: 800; }
  .inv { min-width: 62mm; border: 2px solid var(--navy); border-radius: 14px; overflow: hidden; text-align: center; flex-shrink: 0; }
  .inv .t { background: var(--navy); color: #fff; font-size: 13px; font-weight: 800; padding: 4px; letter-spacing: .5px; }
  .inv .n { font-size: 22px; font-weight: 900; color: var(--navy); padding: 3px 8px 0; letter-spacing: 1px; }
  .inv .d { font-size: 12px; color: var(--muted); padding: 0 8px 6px; }
  .contact { display: flex; justify-content: space-between; margin: 4mm 12mm 0; padding: 2.5mm 4mm; background: var(--sky); border-radius: 10px; font-size: 12.5px; font-weight: 700; color: var(--muted); }

  .page > thead td { padding-bottom: 5mm; } /* المسافة تحت الهيدر في كل صفحة */
  .content { padding: 0 12mm; }
  .strip { display: grid; grid-template-columns: 1.2fr 1fr 1fr auto; border: 1.5px solid var(--line); border-radius: 14px; overflow: hidden; }
  .cell { padding: 3mm 4mm; border-left: 1px solid var(--line); }
  .cell:last-child { border-left: 0; }
  .cell .l { font-size: 11px; color: var(--muted); font-weight: 700; }
  .cell .v { font-size: 15px; font-weight: 900; color: #0F172A; margin-top: 1px; }
  .plate { display: inline-block; border: 2px solid #111; border-radius: 6px; overflow: hidden; margin-top: 2px; }
  .plate .top { display: flex; justify-content: space-between; gap: 18px; background: #2B7BD6; color: #fff; font-size: 9.5px; font-weight: 900; padding: 0 6px; }
  .plate .body { display: flex; align-items: center; gap: 7px; padding: 1px 8px; font-size: 15px; font-weight: 900; letter-spacing: 2px; }
  .plate .sep { width: 2px; height: 16px; background: #111; }

  .chips { display: flex; flex-wrap: wrap; gap: 2.5mm; margin-top: 4mm; }
  .chip { background: var(--sky); border-radius: 20px; padding: 3px 12px; font-size: 12.5px; }
  .chip b { color: var(--navy); }

  table.items { width: 100%; margin-top: 5mm; border-collapse: separate; border-spacing: 0; border: 1.5px solid var(--navy); border-radius: 14px; overflow: hidden; font-size: 13px; }
  table.items th { background: var(--navy); color: #fff; font-weight: 800; padding: 7px 9px; text-align: right; }
  table.items td { padding: 7px 9px; border-top: 1px solid var(--line); vertical-align: top; }
  table.items tbody tr:nth-child(even) td { background: #F8FAFD; }
  table.items tr { page-break-inside: avoid; }
  .c { text-align: center !important; } .num { text-align: left !important; font-weight: 800; white-space: nowrap; }
  .tag { display: inline-block; font-size: 11px; font-weight: 800; border-radius: 10px; padding: 1px 9px; }
  .tag.s { background: #E4EAF7; color: var(--blue); } .tag.p { background: #DCFCE7; color: var(--green); }
  .sub { font-size: 11px; color: var(--muted); }

  .bottom { display: grid; grid-template-columns: 1fr 1fr; gap: 4mm; margin-top: 5mm; page-break-inside: avoid; }
  .box { border: 1.5px solid var(--line); border-radius: 14px; padding: 3.5mm 4.5mm; }
  .box h4 { font-size: 13px; color: var(--blue); font-weight: 900; margin-bottom: 2mm; }
  .row { display: flex; justify-content: space-between; font-size: 13.5px; padding: 1.4mm 0; }
  .row span { color: var(--muted); } .row b { font-weight: 800; }
  .row.total { border-top: 1px dashed var(--line); margin-top: 1mm; padding-top: 2mm; }
  .due { color: var(--red); }
  .pay-hist { margin-top: 1.5mm; font-size: 11px; color: var(--muted); border-top: 1px dashed var(--line); padding-top: 1.5mm; }
  .net { display: flex; justify-content: space-between; align-items: center; background: var(--blue); color: #fff; border-radius: 12px; padding: 3mm 4.5mm; margin-top: 2mm; }
  .net span { font-size: 14px; font-weight: 700; } .net b { font-size: 24px; font-weight: 900; color: var(--amber); }
  .status { margin-top: 2.5mm; text-align: center; font-weight: 900; font-size: 13px; border-radius: 10px; padding: 1.5mm; }
  .bul { list-style: none; } .bul li { position: relative; padding: 1mm 5mm 1mm 0; font-weight: 700; line-height: 1.7; page-break-inside: avoid; overflow-wrap: anywhere; }
  .bul li::before { content: ''; position: absolute; right: 0; top: calc(1mm + .62em); width: 7px; height: 7px; border-radius: 50%; background: currentColor; }
  .recs { margin-top: 4mm; background: var(--sky); border: 1.5px solid #C6D3EC; border-radius: 14px; padding: 3mm 4.5mm; font-size: 13.5px; }
  .recs .bul li::before { background: var(--amber); }
  .recs h4 { font-size: 13.5px; color: var(--blue); font-weight: 900; margin-bottom: 1mm; }
  .rep-title { text-align: center; font-size: 22px; font-weight: 900; color: var(--navy); margin-bottom: 4mm; }
  .rep-box { margin-top: 5mm; border: 1.5px solid; border-radius: 14px; overflow: hidden; font-size: 15px; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
  .rep-box h3 { font-size: 16px; font-weight: 900; color: #fff; padding: 2mm 4.5mm; page-break-after: avoid; } .rep-box .bul { padding: 3mm 4.5mm; }
  .rep-box .bul li::before { background: var(--dot); }
  .rep-box.ok { border-color: var(--green); --dot: var(--green); } .rep-box.ok h3 { background: var(--green); }
  .rep-box.no { border-color: var(--red); --dot: var(--red); } .rep-box.no h3 { background: var(--red); }
  @media screen { .rep-row > td { padding-bottom: 8mm !important; border-bottom: 3px dashed var(--line); } .rep-row + tr .content { padding-top: 8mm; } }
  @media print { .rep-row { break-after: page; page-break-after: always; } .sheet::before { position: fixed !important; } }
  .draft-note { margin-bottom: 4mm; text-align: center; background: #FFFBEB; border: 2px dashed #B45309; border-radius: 14px; padding: 3mm 4mm; color: #92400E; }
  .draft-note b { display: block; font-size: 19px; font-weight: 900; } .draft-note span { font-size: 14px; font-weight: 700; }
  .st-draft { background: #FEF3C7; color: #92400E; }
  ${draft ? `.sheet::before { content: 'معاينة'; position: absolute; top: 135mm; left: 50%; transform: translate(-50%, -50%) rotate(-24deg); font-size: 130px; font-weight: 900; color: rgba(185,28,28,0.10); white-space: nowrap; pointer-events: none; z-index: 5; }` : ''}
  .haj-paid { margin-top: 5mm; text-align: center; font-size: 22px; font-weight: 900; color: var(--green); background: #ECFDF5; border: 2px solid var(--green); border-radius: 14px; padding: 5mm; page-break-inside: avoid; }
  .st-paid { background: #D1FAE5; color: var(--green); } .st-due { background: #FEE2E2; color: var(--red); }

  .warranty { margin-top: 5mm; font-size: 11.5px; color: var(--muted); line-height: 1.8; border-right: 3px solid var(--amber); padding-right: 3mm; page-break-inside: avoid; }
  .warranty b { color: var(--navy); }

  .ftr-in { display: flex; justify-content: space-between; padding: 3mm 12mm; font-size: 11.5px; color: var(--muted); border-top: 1px solid var(--line); }
  .band2 { height: 3mm; background: linear-gradient(100deg, var(--amber) 0 22%, var(--blue) 22%); }
  .ftr-space { height: 16mm; }
  .screen-ftr { margin-top: 10mm; }

  @page { size: A4; margin: 0; }
  @media print {
    html, body { background: #fff; }
    .toolbar { display: none !important; }
    .sheet { width: auto; min-height: 0; margin: 0; box-shadow: none; }
    .ftr-wrap { position: fixed; bottom: 0; left: 0; right: 0; background: #fff; }
    .screen-ftr { display: none; }
  }
  @media screen { .ftr-wrap { display: none; } }
</style>
</head>
<body>
  <div class="toolbar">
    <button type="button" onclick="window.print()">طباعة / حفظ PDF</button>
    ${meta.waUrl ? `<a class="wa" href="${meta.waUrl}" target="_blank">إرسال واتساب للعميل</a>` : ''}
    <button type="button" class="close" onclick="window.close()">إغلاق</button>
  </div>
  <div class="sheet">
    <table class="page">
      <thead><tr><td>${header}</td></tr></thead>
      <tfoot><tr><td><div class="ftr-space"></div></td></tr></tfoot>
      <tbody>${reportPage ? `<tr class="rep-row"><td><div class="content">${reportPage}</div></td></tr>` : ''}<tr><td><div class="content">${body}</div><div class="screen-ftr">${footer}</div></td></tr></tbody>
    </table>
  </div>
  <div class="ftr-wrap">${footer}</div>
</body>
</html>`;
    return stripEmoji(html);
  },

  // الطباعة بنفس تصميم الفاتورة (من غير ما نفتح نافذة جديدة)
  async printStandardInvoice(invoice) {
    const meta = await this.getCenterMeta(invoice);
    const html = this.buildInvoiceHtml(invoice, 'standard', meta);
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:210mm;height:297mm;border:0;';
    document.body.appendChild(frame);
    frame.contentDocument.open();
    frame.contentDocument.write(html);
    frame.contentDocument.close();
    await new Promise(r => setTimeout(r, 300));
    try { await Promise.race([frame.contentDocument.fonts?.ready, new Promise(r => setTimeout(r, 2000))]); } catch (e) {}
    frame.contentWindow.focus();
    frame.contentWindow.print();
    setTimeout(() => frame.remove(), 60000);
  },

  // التصميم القديم: مستخدم للبون الحراري بس
  buildInvoiceHtmlLegacy(invoice, mode, meta) {
    const dateFormatted = new Date(invoice.date || invoice.createdAt).toLocaleDateString('ar-EG', {
      year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit'
    });

    const isThermal = mode === 'thermal';

    return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>فاتورة صيانة #${invoice.id} - ${invoice.customerName}</title>
  <style>
    ${fontService.css()}

    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
    }

    body {
      font-family: 'Cairo', 'Segoe UI', Tahoma, Arial, sans-serif;
      background: #E2E8F0;
      color: #0F172A;
      direction: rtl;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }

    /* شريط الأدوات العلوي للشاشة (يختفي عند الطباعة والحفظ PDF) */
    .screen-toolbar {
      background: #0F172A;
      padding: 12px 20px;
      display: flex;
      justify-content: center;
      align-items: center;
      gap: 14px;
      position: sticky;
      top: 0;
      z-index: 9999;
      box-shadow: 0 4px 15px rgba(0,0,0,0.3);
    }

    .btn-action {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      padding: 10px 20px;
      border-radius: 8px;
      font-size: 16px;
      font-weight: 800;
      font-family: inherit;
      cursor: pointer;
      border: none;
      text-decoration: none;
      transition: all 0.2s ease;
    }

    .btn-print {
      background: linear-gradient(135deg, #2563EB, #1D4ED8);
      color: #FFFFFF;
      box-shadow: 0 4px 10px rgba(37,99,235,0.4);
    }
    .btn-print:hover { background: #1D4ED8; transform: translateY(-1px); }

    .btn-whatsapp {
      background: #10B981;
      color: #FFFFFF;
    }
    .btn-whatsapp:hover { background: #059669; }

    .btn-close {
      background: #475569;
      color: #FFFFFF;
    }
    .btn-close:hover { background: #334155; }

    /* الحاوية الورقية للفاتورة */
    .invoice-sheet {
      background: #FFFFFF;
      margin: 24px auto;
      box-shadow: 0 10px 25px rgba(0,0,0,0.15);
      border-radius: 4px;
      color: #000000;
      ${isThermal ? 'width: 80mm; padding: 14px 10px;' : 'width: 148mm; min-height: 210mm; padding: 14mm 12mm; border: 2px solid #000;'}
    }

    /* نمرة العربية الرسمية المصغرة داخل الفاتورة */
    .plate-badge {
      display: inline-flex;
      flex-direction: column;
      border: 1.5px solid #000;
      border-radius: 4px;
      overflow: hidden;
      background: #FFF;
      vertical-align: middle;
      margin: 0 4px;
    }
    .plate-badge-top {
      background: #0284C7;
      color: #FFF;
      font-size: 9px;
      font-weight: 900;
      padding: 1px 6px;
      display: flex;
      justify-content: space-between;
      line-height: 1;
    }
    .plate-badge-body {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 2px 6px;
      font-weight: 900;
      font-size: 13px;
      line-height: 1;
      gap: 6px;
    }

    /* رأس وتفاصيل الفاتورة العلوية */
    .invoice-header-block {
      page-break-inside: avoid;
      break-inside: avoid;
      page-break-after: avoid;
      break-after: avoid;
    }

    /* جدول الخدمات وقطع الغيار */
    table.data-table {
      width: 100%;
      border-collapse: collapse;
      margin: 8px 0;
      font-size: ${isThermal ? '12px' : '12.5px'};
      page-break-inside: auto;
      break-inside: auto;
    }
    table.data-table thead {
      display: table-header-group !important;
    }
    table.data-table tbody {
      display: table-row-group;
    }
    table.data-table th, table.data-table td {
      border: 1px solid #000;
      padding: ${isThermal ? '5px 4px' : '5px 8px'};
      text-align: right;
    }
    table.data-table th {
      background: #F1F5F9 !important;
      font-weight: 800;
      font-size: 12px;
    }
    table.data-table tbody tr {
      page-break-inside: avoid !important;
      break-inside: avoid !important;
    }

    /* الكتلة السفلية للفاتورة: ملخص الحساب + شروط الضمان + التوقيعات (كتلة موحدة غير منكسرة) */
    .invoice-bottom-block {
      page-break-inside: avoid !important;
      break-inside: avoid !important;
      margin-top: 10px;
    }

    .summary-and-warranty-section {
      page-break-inside: avoid !important;
      break-inside: avoid !important;
    }

    .invoice-footer-signature {
      page-break-inside: avoid !important;
      break-inside: avoid !important;
      margin-top: 10px;
      padding-top: 6px;
      border-top: 1.5px solid #000;
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 11px;
    }

    /* إعدادات الطباعة الدقيقة وحفظ الـ PDF */
    @media print {
      body {
        background: #FFFFFF !important;
        padding: 0 !important;
        margin: 0 !important;
      }
      .no-print {
        display: none !important;
      }
      .invoice-sheet {
        margin: 0 auto !important;
        box-shadow: none !important;
        border-radius: 0 !important;
        ${isThermal ? 'width: 74mm !important; padding: 4px !important; border: 1px dashed #000 !important;' : 'width: 100% !important; max-width: 190mm !important; border: 2px solid #000 !important; padding: 8mm 10mm !important; box-sizing: border-box !important; -webkit-box-decoration-break: clone; box-decoration-break: clone;'}
      }
      @page {
        margin: ${isThermal ? '2mm' : '8mm 10mm'};
        size: ${isThermal ? '76mm auto' : 'A4 portrait'};
      }
    }
  </style>
</head>
<body>

  <!-- شريط التحكم والإرسال (يختفي عند الطباعة أو التصدير لـ PDF) -->
  <div class="screen-toolbar no-print">
    <div style="color: #F8FAFC; font-weight: 800; font-size: 15px; margin-left: 10px;">
      📸 يمكنك تصوير الشاشة بالموبايل أو حفظها
    </div>
    <button type="button" class="btn-action btn-print" onclick="window.print()">
      🖨️ طباعة ورقية / حفظ PDF
    </button>
    ${meta.waUrl ? `
      <a href="${meta.waUrl}" target="WhatsAppTab" class="btn-action btn-whatsapp">
        📱 إرسال واتساب للزبون
      </a>
    ` : ''}
    <button type="button" class="btn-action btn-close" onclick="window.close()">
      ✕ إغلاق
    </button>
  </div>

  <!-- جسم الفاتورة (A4 القياسية أو البون الحراري) -->
  <div class="invoice-sheet">
    ${isThermal ? this.renderThermalContent(invoice, meta, dateFormatted) : this.renderStandardA4Content(invoice, meta, dateFormatted)}
  </div>
</body>
</html>`;
  },

  // محتوى الفاتورة النظامية A4 المعتمدة (مع تدفق طبيعي للجدول وتكرار عنوان الجدول تلقائياً في الصفحة الثانية وتثبيت الملخص والفوتر في نهاية الفاتورة)
  renderStandardA4Content(invoice, meta, dateFormatted) {
    return `
      <!-- 1. الهيدر الرئيسي وبيانات العميل والسيارة والصيانة (أعلى الصفحة الأولى) -->
      <div class="invoice-header-block">
        <div style="display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #000; padding-bottom: 8px; margin-bottom: 8px;">
          <div>
            <h1 style="font-size: 22px; font-weight: 900; margin-bottom: 3px; color: #000;">${meta.centerName}</h1>
            <div style="font-size: 13px; color: #333; font-weight: 700;">صيانة السيارات وضبط الزوايا والعفشة والمخرطة</div>
            <div style="font-size: 11px; color: #555;">${meta.centerAddress} ${meta.centerPhone ? '| ت: ' + meta.centerPhone : ''}</div>
          </div>
          <div style="text-align: left;">
            <div style="border: 2px solid #000; padding: 4px 10px; border-radius: 4px; font-size: 15px; font-weight: 900; display: inline-block;">
              فاتورة رقم: ${invNo(invoice)}
            </div>
            <div style="font-size: 11px; margin-top: 4px; color: #444;">${dateFormatted}</div>
          </div>
        </div>

        <!-- شبكة بيانات العميل والسيارة الثابتة بالأعلى -->
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px; background: #F8FAFC; border: 1.5px solid #CBD5E1; padding: 8px 10px; border-radius: 4px; margin-bottom: 8px; font-size: 13px;">
          <div>
            <div><strong>اسم العميل:</strong> ${invoice.customerName}</div>
            <div style="margin-top: 2px;"><strong>رقم التليفون:</strong> ${invoice.customerPhone}</div>
          </div>
          <div>
            <div><strong>السيارة:</strong> ${invoice.carInfo}</div>
            <div style="margin-top: 2px; display: flex; align-items: center;">
              <strong>نمرة اللوحة:</strong>
              <div class="plate-badge">
                <div class="plate-badge-top"><span>مصر</span><span>EGYPT</span></div>
                <div class="plate-badge-body">
                  <span>${invoice.plateLetters || ''}</span>
                  <span style="width:1.5px;height:12px;background:#000;"></span>
                  <span dir="ltr">${invoice.plateNumbers || ''}</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- تفاصيل الصيانة الفنية -->
        ${(invoice.problem || invoice.suspensionNote || invoice.futureNeeds) ? `
          <div style="border: 1px solid #CBD5E1; background: #FFF; padding: 6px 10px; border-radius: 4px; margin-bottom: 8px; font-size: 12px; line-height: 1.5;">
            ${invoice.problem ? `<div><strong>⚠️ مشكلة السيارة قبل الصيانة:</strong> ${invoice.problem}</div>` : ''}
            ${invoice.suspensionNote ? `<div><strong>🛠️ صيانة العفشة المنفذة:</strong> ${invoice.suspensionNote}</div>` : ''}
            ${invoice.futureNeeds ? `<div><strong>💡 الصيانة القادمة المُرشحة:</strong> ${invoice.futureNeeds}</div>` : ''}
          </div>
        ` : ''}
      </div>

      <!-- 2. جدول الخدمات وقطع الغيار (يبدأ فوراً بصفحة 1 ويتدفق للصفحة 2 ويتكرر thead تلقائياً) -->
      <table class="data-table">
        <thead>
          <tr>
            <th style="width: 44%;">البيان / الخدمة / القطعة</th>
            <th style="width: 15%; text-align: center;">النوع</th>
            <th style="width: 11%; text-align: center;">الكمية</th>
            <th style="width: 15%; text-align: center;">السعر</th>
            <th style="width: 15%; text-align: center;">الإجمالي</th>
          </tr>
        </thead>
        <tbody>
          ${(invoice.services || []).map(s => `
            <tr>
              <td>
                <strong>${s.name}</strong>
                ${s.customNote && !String(s.name).includes(s.customNote) ? `<div style="font-size: 11px; color: #444;">• ${s.customNote}</div>` : ''}
                ${s.addons?.length ? `<div style="font-size: 10px; color: #555;">(${s.addons.map(a => a.name).join(' + ')})</div>` : ''}
              </td>
              <td style="font-size: 11px; text-align: center;">مصنعية صيانة</td>
              <td style="text-align: center;">${svcQty(s)}</td>
              <td style="text-align: center;">${svcUnit(s)} ج.م</td>
              <td style="text-align: center; font-weight: 700;">${s.price} ج.م</td>
            </tr>
          `).join('')}
          ${(invoice.parts || []).map(p => `
            <tr>
              <td>
                <strong>${p.name}</strong>
                ${p.isCustom ? '<span style="font-size: 10px; color: #666;"> (خارجي)</span>' : ''}
              </td>
              <td style="font-size: 11px; text-align: center;">قطع غيار</td>
              <td style="text-align: center;">${partQty(p)}</td>
              <td style="text-align: center;">${p.unitPrice} ج.م</td>
              <td style="text-align: center; font-weight: 700;">${partTotal(p)} ج.م</td>
            </tr>
          `).join('')}
        </tbody>
      </table>

      <!-- 3. المربع السفلي المتكامل (ملخص الحساب، شروط الضمان، التوقيعات) - غير قابل للتجزئة ويقع في نهاية الفاتورة -->
      <div class="invoice-bottom-block">
        <div class="summary-and-warranty-section" style="display: flex; justify-content: space-between; gap: 10px;">
          <div style="width: 52%; border: 1px solid #CCC; padding: 6px 8px; border-radius: 4px; font-size: 10.5px; background: #FAFAFA; line-height: 1.4;">
            <div style="font-weight: bold; margin-bottom: 2px;">📌 شروط الضمان:</div>
            <div>• الضمان ساري على ضبط الزوايا والترصيص لمدة 3 أيام من تاريخ الفاتورة.</div>
            <div>• يرجى الاحتفاظ بالفاتورة عند أي مراجعة بالمركز.</div>
          </div>

          <div style="width: 45%; font-size: 12.5px;">
            <div style="display: flex; justify-content: space-between; padding: 2px 0; border-bottom: 1px solid #DDD;">
              <span>المجموع:</span>
              <strong>${invoice.subTotal} ج.م</strong>
            </div>
            ${invoice.discountAmount > 0 ? `
              <div style="display: flex; justify-content: space-between; padding: 2px 0; border-bottom: 1px solid #DDD; color: #DC2626;">
                <span>الخصم:</span>
                <strong>-${invoice.discountAmount} ج.م</strong>
              </div>
            ` : ''}
            <div style="display: flex; justify-content: space-between; padding: 4px 0; border-bottom: 2px solid #000; font-size: 15px; font-weight: 900;">
              <span>الإجمالي الصافي:</span>
              <span>${invoice.netTotal} ج.م</span>
            </div>
            <div style="display: flex; justify-content: space-between; padding: 2px 0;">
              <span>المدفوع:</span>
              <span>${invoice.totalPaid} ج.م</span>
            </div>
            ${invoice.remainingBalance > 0 ? `
              <div style="display: flex; justify-content: space-between; padding: 2px 0; font-weight: 900; color: #DC2626;">
                <span>المتبقي (آجل):</span>
                <span>${invoice.remainingBalance} ج.م</span>
              </div>
            ` : '<div style="color: #059669; font-weight: bold; font-size: 11px; text-align: left; margin-top: 2px;">✅ مدفوع بالكامل</div>'}
          </div>
        </div>

        <!-- الفوتر وتوقيع الإدارة المعتمد -->
        <div class="invoice-footer-signature">
          <div>توقيع العميل: ....................</div>
          <div style="font-weight: bold;">نتمنى لكم قيادة آمنة وسلامة دائمة 🚗🔧</div>
          <div>ختم وتوقيع المركز: ....................</div>
        </div>
      </div>
    `;
  },

  // محتوى البون الحراري 80mm
  renderThermalContent(invoice, meta, dateFormatted) {
    const haj = Boolean(invoice.paidByHaj);
    return `
      <div style="text-align: center; border-bottom: 1px dashed #000; padding-bottom: 6px; margin-bottom: 6px;">
        <div style="font-size: 16px; font-weight: 900;">${meta.centerName}</div>
        <div style="font-size: 11px;">${meta.centerAddress}</div>
        ${meta.centerPhone ? `<div style="font-size: 11px;">ت: ${meta.centerPhone}</div>` : ''}
        <div style="font-size: 12px; font-weight: 800; margin-top: 4px; border: 1px solid #000; padding: 2px; display: inline-block;">إيصال صيانة #${invNo(invoice)}</div>
      </div>

      <div style="font-size: 11.5px; line-height: 1.4; border-bottom: 1px dashed #000; padding-bottom: 6px; margin-bottom: 6px;">
        <div><strong>التاريخ:</strong> ${dateFormatted}</div>
        <div><strong>العميل:</strong> ${invoice.customerName} (${invoice.customerPhone})</div>
        <div><strong>العربية:</strong> ${invoice.carInfo} [ ${invoice.plateFull || (invoice.plateLetters + ' ' + invoice.plateNumbers)} ]</div>
      </div>

      <table class="data-table">
        <thead>
          <tr>
            <th>البيان</th>
            ${haj ? '' : '<th style="width: 25%; text-align: center;">السعر</th>'}
          </tr>
        </thead>
        <tbody>
          ${(invoice.services || []).map(s => `
            <tr>
              <td>• ${s.name}${Number(s.quantity) > 0 ? ` ×${s.quantity}` : ''}</td>
              ${haj ? '' : `<td style="text-align: center;">${s.price} ج.م</td>`}
            </tr>
          `).join('')}
          ${(invoice.parts || []).map(p => `
            <tr>
              <td>• ${p.name} (×${partQty(p)})</td>
              ${haj ? '' : `<td style="text-align: center;">${partTotal(p)} ج.م</td>`}
            </tr>
          `).join('')}
        </tbody>
      </table>

      ${haj ? `<div style="text-align: center; font-size: 14px; font-weight: 900; border: 1.5px solid #000; padding: 5px; margin-top: 6px;">${HAJ_PAID_TEXT}</div>` : `
      <div style="font-size: 12px; line-height: 1.5; border-top: 1px dashed #000; padding-top: 6px;">
        <div style="display: flex; justify-content: space-between;"><span>المجموع:</span><span>${invoice.subTotal} ج.م</span></div>
        ${invoice.discountAmount > 0 ? `<div style="display: flex; justify-content: space-between;"><span>الخصم:</span><span>-${invoice.discountAmount} ج.م</span></div>` : ''}
        <div style="display: flex; justify-content: space-between; font-weight: 900; font-size: 14px; border-top: 1px solid #000; border-bottom: 1px solid #000; padding: 2px 0; margin: 3px 0;">
          <span>الصافي المطلوب:</span><span>${invoice.netTotal} ج.م</span>
        </div>
        <div style="display: flex; justify-content: space-between;"><span>المدفوع:</span><span>${invoice.totalPaid} ج.م</span></div>
        ${invoice.remainingBalance > 0 ? `<div style="display: flex; justify-content: space-between; font-weight: 900;"><span>المتبقي:</span><span>${invoice.remainingBalance} ج.م</span></div>` : ''}
      </div>`}

      <div style="text-align: center; margin-top: 8px; font-size: 10.5px; border-top: 1px dashed #000; padding-top: 4px;">
        <div>الضمان ساري على الزوايا والترصيص 3 أيام</div>
        <div style="font-weight: bold; margin-top: 2px;">شكراً لزيارتكم 🔧</div>
      </div>
    `;
  },

  // للتوافق مع أي استدعاءات قديمة
  renderStandardA5Content(invoice, meta, dateFormatted) {
    return this.renderStandardA4Content(invoice, meta, dateFormatted);
  },

  // نافذة عرض وسجل وبحث الفواتير السابقة
  normalizePhone(phone) {
    let digits = String(phone || '').replace(/\D/g, '');
    if (digits.length === 10 && digits.startsWith('1')) digits = '0' + digits;
    if (digits.length === 12 && digits.startsWith('20')) digits = '0' + digits.substring(2);
    return digits;
  },

  // كل فواتير العميل برقم التليفون: من الجهاز أولاً، ومن Google Sheets لو فيه فواتير من أجهزة تانية
  async getCustomerHistoryByPhone(phone, { includeRemote = true } = {}) {
    const target = this.normalizePhone(phone);
    if (!target) return { phone: target, invoices: [], customer: null, cars: [], remoteChecked: false };

    const [allInvoices, customers, cars] = await Promise.all([
      db.getAll('maintenance'),
      db.getAll('customers'),
      db.getAll('cars')
    ]);
    const local = allInvoices.filter(inv => this.normalizePhone(inv.customerPhone) === target);
    const customer = customers.find(c => this.normalizePhone(c.phone) === target) || null;
    const customerCars = customer ? cars.filter(c => c.customerId === customer.id) : [];

    let remoteChecked = false;
    let remoteOnly = [];
    if (includeRemote && navigator.onLine) {
      const remote = await syncEngine.fetchRemoteCustomerHistory(target);
      if (remote) {
        remoteChecked = true;
        const localIds = new Set(local.map(i => i.id));
        remoteOnly = (remote.invoices || []).filter(i => i && i.id && !localIds.has(i.id)).map(i => ({ ...i, _remote: true }));
      }
    }

    const invoices = [...local, ...remoteOnly].sort((a, b) => new Date(b.date || b.createdAt) - new Date(a.date || a.createdAt));
    return { phone: target, invoices, customer, cars: customerCars, remoteChecked };
  },

  async showCustomerHistoryModal(initialPhone = '') {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
      <div class="modal-content" style="max-width: 950px; width: 95%; max-height: 90vh; display: flex; flex-direction: column; padding: 22px;">
        <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--border-color); padding-bottom: 12px; margin-bottom: 14px;">
          <div style="display: flex; align-items: center; gap: 10px;">
            <span style="font-size: 28px;">🔎</span>
            <h2 style="font-size: 24px; font-weight: 900; margin: 0; color: #FFFFFF;">سجل العميل برقم التليفون</h2>
          </div>
          <button type="button" class="btn btn-secondary" id="btnCloseHistoryModal" style="padding: 6px 16px; min-height: 40px; font-size: 16px;">✕ إغلاق</button>
        </div>
        <form id="historySearchForm" style="display: flex; gap: 10px; margin-bottom: 14px;">
          <input type="tel" id="historyPhoneInput" class="form-control" placeholder="01xxxxxxxxx" maxlength="13"
            value="${this.normalizePhone(initialPhone)}"
            style="flex: 1; height: 48px; font-size: 22px; font-weight: 800; direction: ltr; text-align: right;">
          <button type="submit" class="btn btn-primary" style="padding: 0 24px; height: 48px; font-size: 16px; font-weight: 800;">🔍 بحث</button>
        </form>
        <div id="historyResults" style="flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; padding-right: 4px;"></div>
      </div>
    `;
    document.body.appendChild(overlay);

    const input = overlay.querySelector('#historyPhoneInput');
    const results = overlay.querySelector('#historyResults');
    const money = (n) => `${(Number(n) || 0).toLocaleString('ar-EG')} ج.م`;

    const run = async () => {
      const phone = this.normalizePhone(input.value);
      if (phone.length < 10) {
        results.innerHTML = `<div style="text-align:center;padding:30px;color:var(--text-muted);font-size:18px;">اكتب رقم تليفون العميل (11 رقم) واضغط بحث.</div>`;
        return;
      }
      results.innerHTML = `<div style="text-align:center;padding:30px;color:var(--text-muted);font-size:18px;">⏳ جاري البحث...</div>`;
      const h = await this.getCustomerHistoryByPhone(phone);
      const inv = h.invoices;

      if (!inv.length && !h.customer) {
        results.innerHTML = `<div style="text-align:center;padding:30px;color:var(--text-muted);font-size:18px;">
          لا يوجد عميل أو فواتير مسجلة على الرقم <strong style="direction:ltr;display:inline-block;">${phone}</strong>
          ${h.remoteChecked ? '' : '<div style="font-size:14px;margin-top:8px;">(تم البحث في بيانات الجهاز فقط)</div>'}
        </div>`;
        return;
      }

      const name = h.customer?.name || inv[0]?.customerName || '—';
      const total = inv.reduce((s, i) => s + (Number(i.netTotal) || 0), 0);
      const paid = inv.reduce((s, i) => s + (Number(i.totalPaid) || 0), 0);
      const remaining = inv.reduce((s, i) => s + (Number(i.remainingBalance) || 0), 0);
      const lastVisit = inv[0] ? new Date(inv[0].date || inv[0].createdAt).toLocaleDateString('ar-EG') : '—';
      const carsText = h.cars.length
        ? h.cars.map(c => `${c.brand || ''} ${c.model || ''} [${c.plateFull || `${c.plateLetters || ''} ${c.plateNumbers || ''}`}]`).join(' | ')
        : [...new Set(inv.map(i => i.carInfo).filter(Boolean))].join(' | ') || '—';
      const card = (label, value, color) => `
        <div style="background: var(--bg-surface-elevated); border: 1.5px solid var(--border-color); border-radius: 10px; padding: 10px 14px; text-align: center;">
          <div style="font-size: 13px; color: var(--text-muted);">${label}</div>
          <div style="font-size: 22px; font-weight: 900; color: ${color};">${value}</div>
        </div>`;

      results.innerHTML = `
        <div style="background: rgba(37,99,235,0.12); border: 2px solid #3B82F6; border-radius: 12px; padding: 14px 18px;">
          <div style="font-size: 22px; font-weight: 900; color: #FFF;">👤 ${name}
            <span style="direction:ltr;display:inline-block;color:#38BDF8;font-size:18px;margin-right:8px;">${phone}</span></div>
          <div style="font-size: 14px; color: var(--text-secondary); margin-top: 4px;">🚗 ${carsText}</div>
          ${h.customer?.notes ? `<div style="font-size: 14px; margin-top: 6px; background: rgba(139,92,246,0.12); border: 1px solid rgba(139,92,246,0.4); border-radius: 8px; padding: 6px 10px; color: #E9D5FF;">📝 ${h.customer.notes}</div>` : ''}
          ${(() => { const last = inv.find(x => x.satisfaction)?.satisfaction || h.customer?.lastSatisfaction; const sv = SATISFACTION[last]; return sv ? `<div style="font-size: 14px; margin-top: 6px; color: ${sv.color}; font-weight: 800;">${sv.icon} آخر رأي: ${sv.label}</div>` : ''; })()}
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-top: 12px;">
            ${card('عدد الفواتير', inv.length, '#60A5FA')}
            ${card('إجمالي الفواتير', money(total), '#34D399')}
            ${card('المدفوع', money(paid), '#A7F3D0')}
            ${inv.some(i => i.paidByHaj) ? card('على حساب الحاج', money(inv.reduce((s, i) => s + (Number(i.hajAmount) || 0), 0)), '#2DD4BF') : ''}
            ${card('المتبقي عليه', money(remaining), remaining > 0 ? '#F87171' : '#34D399')}
            ${card('آخر زيارة', lastVisit, '#FBBF24')}
          </div>
          ${h.remoteChecked ? '' : '<div style="font-size:12.5px;color:var(--text-muted);margin-top:8px;">ℹ️ النتائج من بيانات الجهاز (Google Sheets غير متاح حالياً)</div>'}
        </div>
        ${inv.map(i => {
          const d = new Date(i.date || i.createdAt);
          const services = (i.services || []).map(s => s.name).join('، ');
          return `
          <div style="background: var(--bg-surface-elevated); border: 1.5px solid var(--border-color); border-radius: 8px; padding: 12px 16px; display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap;">
            <div style="display: flex; flex-direction: column; gap: 4px; min-width: 250px; flex: 1;">
              <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                <strong style="color: #60A5FA; font-size: 15px; font-family: monospace;">${invNo(i)}</strong>
                <span style="font-size: 13px; color: var(--text-muted);">${d.toLocaleDateString('ar-EG')} ${d.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })}</span>
                ${i._remote ? '<span class="badge" style="font-size:11px;background:rgba(16,185,129,0.15);color:#6EE7B7;">من Google Sheets</span>' : ''}
                ${i.satisfaction && SATISFACTION[i.satisfaction] ? `<span title="${SATISFACTION[i.satisfaction].label}" style="font-size: 18px;">${SATISFACTION[i.satisfaction].icon}</span>` : ''}
                ${i.followUpDate ? `<span style="font-size: 12px; color: #FBBF24;">📅 متابعة ${i.followUpDate}${i.futureNeeds ? ` — ${escHtml(parseBullets(i.futureNeeds).join('، '))}` : ''}</span>` : ''}
              </div>
              <div style="font-size: 14px; color: var(--text-secondary);">🚗 ${i.carInfo || ''} ${i.plateFull ? `| <span style="color:#FBBF24;font-weight:700;">[ ${i.plateFull} ]</span>` : ''}</div>
              ${services ? `<div style="font-size: 13px; color: var(--text-muted);">🔧 ${services}</div>` : ''}
            </div>
            <div style="text-align: left;">
              <div style="font-size: 18px; font-weight: 900; color: #34D399;">${money(i.netTotal)}</div>
              <div style="font-size: 13px; color: var(--text-muted);">${Number(i.remainingBalance) > 0 ? `<span style="color:#F87171;font-weight:800;">متبقي ${money(i.remainingBalance)}</span>` : (i.paidByHaj ? 'سدده الحاج ✅' : 'خالص ✅')}</div>
            </div>
            <div style="display: flex; gap: 8px;">
              <button type="button" class="btn btn-primary btn-hist-pdf" data-inv-id="${i.id}" style="padding: 6px 14px; font-size: 13.5px; min-height: 38px; font-weight: 800;">📄 فتح PDF</button>
              <button type="button" class="btn btn-secondary btn-hist-print" data-inv-id="${i.id}" style="padding: 6px 12px; font-size: 13.5px; min-height: 38px;">🖨️ طباعة</button>
              ${Number(i.remainingBalance) > 0 && !i._remote ? `<button type="button" class="btn btn-success btn-hist-collect" data-inv-id="${i.id}" style="padding: 6px 12px; font-size: 13.5px; min-height: 38px; font-weight: 800;">💰 تحصيل</button>` : ''}
            </div>
          </div>`;
        }).join('')}
      `;

      const byId = (id) => inv.find(x => x.id === id);
      results.querySelectorAll('.btn-hist-pdf').forEach(btn => btn.addEventListener('click', async () => {
        const target = byId(btn.dataset.invId);
        if (target) await this.openInvoicePdf(target);
      }));
      results.querySelectorAll('.btn-hist-collect').forEach(btn => btn.addEventListener('click', () => {
        const target = byId(btn.dataset.invId);
        if (target) showCollectDebtModal(target, (updated) => { run(); this.afterDebtCollected(updated); });
      }));
      results.querySelectorAll('.btn-hist-print').forEach(btn => btn.addEventListener('click', async () => {
        const target = byId(btn.dataset.invId);
        if (target) await this.printInvoice(target, 'standard');
      }));
    };

    overlay.querySelector('#historySearchForm').addEventListener('submit', (e) => { e.preventDefault(); run(); });
    overlay.querySelector('#btnCloseHistoryModal').addEventListener('click', () => overlay.remove());
    setTimeout(() => input.focus(), 50);
    run();
  },

  // مسح فاتورة نهائياً (للمدير بس): بتتمسح من الجهاز والشيت وكل الأجهزة، والقطع بترجع المخزن
  async deleteInvoice(invoiceId) {
    if (!authService.isManager()) throw new Error('مسح الفواتير للمدير بس');
    const inv = await db.get('maintenance', invoiceId);
    if (!inv) throw new Error('الفاتورة مش موجودة');
    const sales = await db.find('sales', x => x.invoiceId === invoiceId);
    for (const sale of sales) await db.delete('sales', sale.id);
    await db.delete('maintenance', invoiceId);
    return { invoice: inv, salesRemoved: sales.length };
  },

  // سجل كل الفواتير: بحث + فلترة بالتاريخ + فتح أي فاتورة PDF تاني أو طباعتها
  async showInvoicesLogModal(initialQuery = '') {
    const PAGE = 50;
    const pad = (n) => String(n).padStart(2, '0');
    const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const invDay = (inv) => dayKey(new Date(inv.date || inv.createdAt));
    const money = (n) => `${(Number(n) || 0).toLocaleString('ar-EG')} ج.م`;
    const today = new Date();
    const weekStart = new Date(today); weekStart.setDate(today.getDate() - ((today.getDay() + 1) % 7)); // السبت
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const ranges = {
      today: [dayKey(today), dayKey(today)],
      week: [dayKey(weekStart), dayKey(today)],
      month: [dayKey(monthStart), dayKey(today)],
      all: ['', '']
    };

    const allInvoices = (await db.getAll('maintenance'))
      .sort((a, b) => new Date(b.date || b.createdAt || 0) - new Date(a.date || a.createdAt || 0));
    const isDesktop = this.isDesktop();
    const isManager = authService.isManager();
    const allExpenses = isManager ? await db.getAll('expenses') : [];

    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay active';
    overlay.innerHTML = `
      <div class="modal-content" style="max-width: 1000px; width: 96%; max-height: 92vh; display: flex; flex-direction: column; padding: 20px;">
        <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--border-color); padding-bottom: 12px; margin-bottom: 12px; gap: 10px; flex-wrap: wrap;">
          <div style="display: flex; align-items: center; gap: 10px;">
            <span style="font-size: 28px;">📋</span>
            <div>
              <h2 style="font-size: 23px; font-weight: 900; margin: 0; color: #FFFFFF;">سجل الفواتير</h2>
              <div style="font-size: 13.5px; color: var(--text-muted); margin-top: 2px;">${isManager ? `كل الفواتير المسجلة: <strong style="color: #34D399;">${allInvoices.length}</strong> — ` : ''}افتح أي فاتورة PDF أو اطبعها تاني</div>
            </div>
          </div>
          <div style="display: flex; gap: 8px;">
            ${isManager ? `<button type="button" class="btn btn-secondary" id="btnLogDuplicates" style="padding: 6px 14px; min-height: 40px; font-size: 14px;">الفواتير المكررة</button>` : ''}
            ${isDesktop ? `<button type="button" class="btn btn-secondary" id="btnLogOpenFolder" style="padding: 6px 14px; min-height: 40px; font-size: 14px;">📁 فولدر الفواتير</button>` : ''}
            <button type="button" class="btn btn-secondary" id="btnCloseLogModal" style="padding: 6px 16px; min-height: 40px; font-size: 16px;">✕ إغلاق</button>
          </div>
        </div>

        <div style="display: flex; gap: 8px; margin-bottom: 10px; flex-wrap: wrap; align-items: center;">
          <input type="text" id="logSearchInput" class="form-control"
            placeholder="🔍 رقم الفاتورة، اسم العميل، التليفون، أو اللوحة..." value="${initialQuery}"
            style="flex: 1; min-width: 240px; height: 42px; font-size: 15px;">
          <div id="logPeriodChips" style="display: flex; gap: 6px; flex-wrap: wrap;">
            <button type="button" class="btn btn-secondary" data-period="today" style="height: 42px; padding: 0 14px; font-size: 14px; font-weight: 700;">النهارده</button>
            <button type="button" class="btn btn-secondary" data-period="week" style="height: 42px; padding: 0 14px; font-size: 14px; font-weight: 700;">الأسبوع ده</button>
            <button type="button" class="btn btn-secondary" data-period="month" style="height: 42px; padding: 0 14px; font-size: 14px; font-weight: 700;">الشهر ده</button>
            <button type="button" class="btn btn-secondary" data-period="all" style="height: 42px; padding: 0 14px; font-size: 14px; font-weight: 700;">الكل</button>
          </div>
        </div>
        <div style="display: flex; gap: 10px; margin-bottom: 10px; flex-wrap: wrap; align-items: center; font-size: 14px; color: var(--text-secondary); font-weight: 700;">
          <label style="display: flex; align-items: center; gap: 6px; margin: 0;">📅 من:
            <input type="date" id="logFromDate" class="form-control" style="height: 38px; min-height: 38px; width: 160px; direction: ltr; font-size: 14px;">
          </label>
          <label style="display: flex; align-items: center; gap: 6px; margin: 0;">إلى:
            <input type="date" id="logToDate" class="form-control" style="height: 38px; min-height: 38px; width: 160px; direction: ltr; font-size: 14px;">
          </label>
        </div>

        <div id="logSummary" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 8px; margin-bottom: 10px;"></div>

        <div id="invoicesLogListContainer" style="flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; padding-right: 4px;"></div>
      </div>
    `;
    document.body.appendChild(overlay);

    const searchInput = overlay.querySelector('#logSearchInput');
    const fromInput = overlay.querySelector('#logFromDate');
    const toInput = overlay.querySelector('#logToDate');
    const listContainer = overlay.querySelector('#invoicesLogListContainer');
    const summaryEl = overlay.querySelector('#logSummary');
    const chips = [...overlay.querySelectorAll('#logPeriodChips [data-period]')];
    let filtered = [];
    let shown = 0;

    const highlightChip = () => {
      const match = Object.entries(ranges).find(([, [f, t]]) => f === fromInput.value && t === toInput.value);
      chips.forEach(c => {
        const active = match && c.dataset.period === match[0];
        c.style.background = active ? '#2563EB' : '';
        c.style.color = active ? '#FFFFFF' : '';
        c.style.borderColor = active ? '#60A5FA' : '';
      });
    };

    const rowHtml = (inv) => {
      const d = new Date(inv.date || inv.createdAt);
      const plate = inv.plateFull || `${inv.plateLetters || ''} ${inv.plateNumbers || ''}`.trim();
      return `
        <div style="background: var(--bg-surface-elevated); border: 1.5px solid var(--border-color); border-radius: 8px; padding: 10px 14px; display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap;">
          <div style="display: flex; flex-direction: column; gap: 3px; min-width: 240px; flex: 1;">
            <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
              <strong style="color: #60A5FA; font-size: 14.5px; font-family: monospace;">${invNo(inv)}</strong>
              <span style="font-size: 12.5px; color: var(--text-muted);">${d.toLocaleDateString('ar-EG')} ${d.toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit' })}</span>
              ${inv.satisfaction && SATISFACTION[inv.satisfaction] ? `<span title="${SATISFACTION[inv.satisfaction].label}" style="font-size: 18px;">${SATISFACTION[inv.satisfaction].icon}</span>` : ''}
              ${inv.followUpDate ? `<span style="font-size: 12px; color: #FBBF24;">📅 متابعة ${inv.followUpDate}</span>` : ''}
            </div>
            <div style="font-size: 16px; font-weight: 800; color: #FFFFFF;">
              👤 ${inv.customerName || '—'} <span style="direction: ltr; display: inline-block; color: #38BDF8; font-size: 14px;">${inv.customerPhone || ''}</span>
            </div>
            <div style="font-size: 13px; color: var(--text-secondary);">🚗 ${inv.carInfo || ''} ${plate ? `| <span style="color: #FBBF24; font-weight: 700;">[ ${plate} ]</span>` : ''}</div>
          </div>
          <div style="text-align: left; min-width: 110px;">
            <div style="font-size: 17px; font-weight: 900; color: #34D399;">${money(inv.netTotal)}</div>
            <div style="font-size: 12.5px; color: var(--text-muted);">${Number(inv.remainingBalance) > 0 ? `<span style="color: #F87171; font-weight: 800;">متبقي ${money(inv.remainingBalance)}</span>` : (inv.paidByHaj ? 'سدده الحاج ✅' : 'خالص ✅')}</div>
          </div>
          <div style="display: flex; gap: 6px; align-items: center; flex-wrap: wrap;">
            <button type="button" class="btn btn-primary" data-act="pdf" data-inv-id="${inv.id}" style="padding: 6px 14px; font-size: 13.5px; min-height: 38px; font-weight: 800; background: linear-gradient(135deg, #2563EB, #1D4ED8);">📄 فتح PDF</button>
            <button type="button" class="btn btn-secondary" data-act="preview" data-inv-id="${inv.id}" style="padding: 6px 10px; font-size: 13px; min-height: 38px;" title="معاينة على الشاشة">👁️</button>
            <button type="button" class="btn btn-secondary" data-act="print" data-inv-id="${inv.id}" style="padding: 6px 10px; font-size: 13px; min-height: 38px;">🖨️ طباعة</button>
            <button type="button" class="btn btn-secondary" data-act="thermal" data-inv-id="${inv.id}" style="padding: 6px 10px; font-size: 13px; min-height: 38px;">🧾 بون</button>
            <button type="button" class="btn btn-secondary" data-act="wa" data-inv-id="${inv.id}" style="padding: 6px 10px; font-size: 14px; min-height: 38px;" title="إرسال واتساب">📱</button>
            ${isManager ? `<button type="button" class="btn btn-danger" data-act="delete" data-inv-id="${inv.id}" style="padding: 6px 10px; font-size: 13px; min-height: 38px;" title="مسح الفاتورة نهائياً">🗑️</button>` : ''}
            ${Number(inv.remainingBalance) > 0 ? `<button type="button" class="btn btn-success" data-act="collect" data-inv-id="${inv.id}" style="padding: 6px 10px; font-size: 13px; min-height: 38px; font-weight: 800;">💰 تحصيل</button>` : ''}
          </div>
        </div>`;
    };

    const renderMore = () => {
      const next = filtered.slice(shown, shown + PAGE);
      listContainer.querySelector('#btnLogMore')?.remove();
      listContainer.insertAdjacentHTML('beforeend', next.map(rowHtml).join(''));
      shown += next.length;
      if (shown < filtered.length) {
        listContainer.insertAdjacentHTML('beforeend', `
          <button type="button" class="btn btn-secondary" id="btnLogMore" style="min-height: 44px; font-size: 15px; font-weight: 800; justify-content: center;">
            ⬇️ عرض المزيد (${filtered.length - shown} فاتورة كمان)
          </button>`);
      }
    };

    const apply = () => {
      const q = searchInput.value.trim().toLowerCase();
      const from = fromInput.value, to = toInput.value;
      filtered = allInvoices.filter(inv => {
        const day = invDay(inv);
        if (from && day < from) return false;
        if (to && day > to) return false;
        if (!q) return true;
        return [inv.id, inv.invoiceNo, inv.customerName, inv.customerPhone, inv.carInfo, inv.plateFull, inv.plateLetters, inv.plateNumbers]
          .some(v => v && String(v).toLowerCase().includes(q));
      });

      const sum = (k) => filtered.reduce((s, i) => s + (Number(i[k]) || 0), 0);
      const card = (label, value, color, note = '') => `
        <div style="background: var(--bg-input); border: 1px solid var(--border-color); border-radius: 8px; padding: 6px 10px; text-align: center;">
          <div style="font-size: 12px; color: var(--text-muted);">${label}</div>
          <div style="font-size: 17px; font-weight: 900; color: ${color};">${value}</div>
          ${note ? `<div style="font-size: 11.5px; color: var(--text-muted);">${note}</div>` : ''}
        </div>`;
      if (isManager) {
        // الصافي = المحصّل - مصاريف نفس الفترة. مع البحث مش بيظهر: المصاريف للمركز كله مش لعميل معين
        const spent = allExpenses.filter(e => financeService.inRange(e.date, { from, to })).reduce((s, e) => s + (Number(e.amount) || 0), 0);
        const net = sum('totalPaid') - spent;
        summaryEl.innerHTML = card('عدد الفواتير', filtered.length, '#60A5FA') + card('الإجمالي', money(sum('netTotal')), '#34D399')
          + card('المحصّل', money(sum('totalPaid')), '#A7F3D0')
          + (q ? '' : card('الصافي', money(net), net < 0 ? '#F87171' : '#34D399', `بعد خصم مصاريف ${money(spent)}`))
          + card('المتبقي', money(sum('remainingBalance')), '#F87171')
          + (sum('hajAmount') > 0 ? card('على حساب الحاج', money(sum('hajAmount')), '#2DD4BF') : '');
      } else {
        // الكاشير مش بيشوف أي إجماليات أو إحصائيات (الأرقام مش موجودة أصلاً في الشاشة)
        const locked = (label) => `
          <div style="background: var(--bg-input); border: 1px solid var(--border-color); border-radius: 8px; padding: 6px 10px; text-align: center; position: relative; overflow: hidden;">
            <div style="font-size: 12px; color: var(--text-muted);">${label}</div>
            <div style="font-size: 17px; font-weight: 900; color: var(--text-muted); filter: blur(6px); user-select: none;">00,000 ج.م</div>
          </div>`;
        summaryEl.innerHTML = locked('عدد الفواتير') + locked('الإجمالي') + locked('المحصّل') + locked('الصافي') + locked('المتبقي')
          + `<div style="grid-column: 1 / -1; text-align: center; font-size: 12.5px; color: var(--text-muted);">🔒 الإجماليات والإحصائيات للمدير بس</div>`;
      }

      shown = 0;
      listContainer.innerHTML = filtered.length ? '' : `<div style="text-align: center; padding: 40px; color: var(--text-muted); font-size: 18px;">لا توجد فواتير مطابقة.</div>`;
      if (filtered.length) renderMore();
      highlightChip();
    };

    listContainer.addEventListener('click', async (e) => {
      if (e.target.closest('#btnLogMore')) { renderMore(); return; }
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const inv = allInvoices.find(x => x.id === btn.dataset.invId);
      if (!inv) return;
      const act = btn.dataset.act;
      if (act === 'pdf') {
        btn.disabled = true;
        try { await this.openInvoicePdf(inv); } finally { btn.disabled = false; }
      } else if (act === 'preview') await this.previewInvoice((await db.get('maintenance', inv.id)) || inv, {
        actions: [
          { label: '🖨️ طباعة', className: 'btn-primary', onClick: () => this.printInvoice(inv, 'standard') },
          { label: '📄 فتح PDF', className: 'btn-success', onClick: () => this.openInvoicePdf(inv) }
        ]
      });
      else if (act === 'print') await this.printInvoice((await db.get('maintenance', inv.id)) || inv, 'standard');
      else if (act === 'thermal') await this.printInvoice(inv, 'thermal');
      else if (act === 'wa') this.sendWhatsApp(inv);
      else if (act === 'delete') {
        const ok = await modal.confirm({
          title: 'مسح الفاتورة نهائياً',
          message: `هتتمسح فاتورة ${inv.id} للعميل ${inv.customerName || ''} بمبلغ ${inv.netTotal || 0} ج.م من البرنامج والشيت وكل الأجهزة، والقطع اللي فيها هترجع المخزن. المسح مش بيترجع. متأكد؟`,
          confirmText: 'أيوه، امسحها',
          cancelText: 'لأ',
          type: 'danger'
        });
        if (!ok) return;
        try {
          await this.deleteInvoice(inv.id);
          const i = allInvoices.findIndex(x => x.id === inv.id);
          if (i >= 0) allInvoices.splice(i, 1);
          toast.success(`اتمسحت الفاتورة ${inv.id}`);
          apply();
        } catch (err) {
          toast.error(err.message);
        }
      }
      else if (act === 'collect') showCollectDebtModal(inv, (updated) => {
        Object.assign(inv, updated);
        apply();
        this.afterDebtCollected(updated);
      });
    });

    let debounceTimer;
    searchInput.addEventListener('input', () => { clearTimeout(debounceTimer); debounceTimer = setTimeout(apply, 200); });
    fromInput.addEventListener('change', apply);
    toInput.addEventListener('change', apply);
    chips.forEach(c => c.addEventListener('click', () => {
      [fromInput.value, toInput.value] = ranges[c.dataset.period];
      apply();
    }));

    overlay.querySelector('#btnLogDuplicates')?.addEventListener('click', () => showDuplicatesModal(this, (ids) => {
      for (const id of ids) {
        const i = allInvoices.findIndex(x => x.id === id);
        if (i >= 0) allInvoices.splice(i, 1);
      }
      apply();
    }));
    overlay.querySelector('#btnLogOpenFolder')?.addEventListener('click', () => window.desktopAPI.openInvoicesFolder());
    overlay.querySelector('#btnCloseLogModal').addEventListener('click', () => overlay.remove());
    overlay.addEventListener('click', (e) => { if (e.target === overlay) overlay.remove(); });

    // البداية: لو فيه بحث جاهز نعرض كل الفواتير، غير كده فواتير الشهر ده
    [fromInput.value, toInput.value] = initialQuery ? ranges.all : ranges.month;
    apply();
    setTimeout(() => searchInput.focus(), 50);
  }
};
