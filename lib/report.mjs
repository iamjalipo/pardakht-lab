const ORDER = ['critical', 'high', 'medium', 'low'];
const SEVERITY = { en: { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' }, fa: { critical: 'بحرانی', high: 'زیاد', medium: 'متوسط', low: 'کم' } };

export const RULES = {
  unpaid_confirmed: {
    en: ['Unpaid order was confirmed', 'Only the gateway may say an order is paid: a verify answer for this order\'s own payment and receipt, or a webhook whose signature was checked. Never the callback parameters.'],
    fa: ['سفارش پرداخت‌نشده تأیید شد', 'فقط خود درگاه می‌تواند بگوید سفارش پرداخت شده: پاسخ verify برای شناسه و رسید همین سفارش، یا وب‌هوکی که امضایش بررسی شده؛ نه پارامترهای callback.'],
  },
  price_tampered: {
    en: ['A customer can lower the price in the browser', 'Never take a price, total or discount from the request. Look the price up on the server, and accept only whole, positive quantities.'],
    fa: ['مشتری می‌تواند قیمت را در مرورگر کم کند', 'قیمت، جمع یا تخفیف را از درخواست مشتری نگیرید. قیمت را در سرور از دیتابیس بخوانید و فقط تعداد صحیح و مثبت قبول کنید.'],
  },
  underpaid_confirmed: {
    en: ['Order was confirmed for less money than its price', 'Compare the amount the gateway reports with the order amount stored on the server.'],
    fa: ['سفارش با مبلغ کمتر از قیمت تأیید شد', 'مبلغ اعلام‌شدهٔ درگاه را با مبلغ ذخیره‌شدهٔ سفارش در سرور مقایسه کنید.'],
  },
  overpaid_confirmed: {
    en: ['Order was confirmed although the paid amount is higher than its price', 'A different amount usually means a unit mistake (Toman/Rial) or a mixed-up payment. Hold it for review.'],
    fa: ['سفارش با مبلغ بیشتر از قیمت تأیید شد', 'اختلاف مبلغ معمولاً نشانهٔ اشتباه تومان و ریال یا جابه‌جایی پرداخت است. برای بررسی نگهش دارید.'],
  },
  confirmed_without_proof: {
    en: ['Order was confirmed without a readable answer from the gateway', 'Treat a timeout, an error or an unreadable answer as "unknown", never as success.'],
    fa: ['سفارش بدون پاسخ معتبر درگاه تأیید شد', 'قطعی، خطا یا پاسخ ناخوانا یعنی «نامعلوم»، نه موفق.'],
  },
  paid_rejected: {
    en: ['Paid order was rejected for good', 'The customer paid and the order is closed as failed. Do not make a failure final until the gateway itself says it is not paid.'],
    fa: ['سفارش پرداخت‌شده برای همیشه رد شد', 'مشتری پول داده و سفارش ناموفق بسته شده است. تا وقتی خود درگاه نگفته پرداخت نشده، شکست را نهایی نکنید.'],
  },
  late_payment_rejected: {
    en: ['Order was closed while the payer was still paying', 'An early or forged callback, or a hasty reconciliation, closed the order; the real payment that followed was refused.'],
    fa: ['سفارش وسط پرداخت مشتری بسته شد', 'callback زودهنگام یا جعلی، یا تطبیق عجولانه، سفارش را بست و پرداخت واقعیِ بعد از آن پذیرفته نشد.'],
  },
  applied_wrong_count: {
    en: ['One payment was not applied exactly once', 'Lock the order row and check its state inside the same transaction that applies the payment.'],
    fa: ['یک پرداخت دقیقاً یک بار اعمال نشد', 'ردیف سفارش را قفل کنید و وضعیتش را داخل همان تراکنشی بررسی کنید که پرداخت را اعمال می‌کند.'],
  },
  applied_without_paid: {
    en: ['Payment took effect although the order is not paid', 'Apply the payment and mark the order paid in one transaction, only after the gateway confirms it.'],
    fa: ['پرداخت اعمال شد ولی سفارش پرداخت‌شده نیست', 'اعمال پرداخت و تغییر وضعیت سفارش باید در یک تراکنش و فقط بعد از تأیید درگاه انجام شود.'],
  },
  confirmed_not_settled: {
    en: ['Order was confirmed but the payment was never settled', 'This gateway needs a settle call after verify, or the money may not reach you. If your app settles later on purpose, set settle.required to false in the profile.'],
    fa: ['سفارش تأیید شد ولی پرداخت settle نشد', 'این درگاه بعد از verify به settle نیاز دارد، وگرنه ممکن است پول به حساب شما نرسد. اگر برنامه عمداً دیرتر settle می‌کند، در پروفایل settle.required را false بگذارید.'],
  },
  paid_rejected_returned: {
    en: ['Paid order was rejected and only the gateway\'s timeout returns the money', 'The app never verified the payment. The customer gets the money back later, but the sale is lost.'],
    fa: ['سفارش پرداخت‌شده رد شد و پول فقط با مهلت درگاه برمی‌گردد', 'برنامه پرداخت را verify نکرده است. پول مشتری بعداً برمی‌گردد ولی فروش از دست رفته است.'],
  },
  paid_unresolved: {
    en: ['Paid order stays open even after the gateway recovers', 'Add a reconciliation job that verifies open payments again.'],
    fa: ['سفارش پرداخت‌شده حتی بعد از سالم‌شدن درگاه باز می‌ماند', 'یک کار دوره‌ای لازم است که پرداخت‌های باز را دوباره verify کند.'],
  },
  paid_rejected_temporarily: {
    en: ['Paid order was shown as rejected, then recovered', 'The customer may pay again in the meantime. Show "being checked" instead.'],
    fa: ['سفارش پرداخت‌شده اول رد شد و بعد درست شد', 'مشتری ممکن است در این فاصله دوباره پول بدهد. به‌جای رد، «در حال بررسی» نشان دهید.'],
  },
  start_error: {
    en: ['App crashes when the gateway fails at the start of a payment', 'Catch connection errors and unreadable answers from the payment request and show a clear message.'],
    fa: ['خرابی درگاه در شروع پرداخت، برنامه را از کار می‌اندازد', 'خطای اتصال و پاسخ ناخوانای درخواست پرداخت را مدیریت کنید و پیام روشن نشان دهید.'],
  },
  callback_error: {
    en: ['Customer sees a server error when returning from the gateway', 'Handle unknown ids and verify failures, and show the order\'s real state.'],
    fa: ['مشتری هنگام برگشت از درگاه خطای سرور می‌بیند', 'شناسهٔ ناشناخته و خطای verify را مدیریت کنید و وضعیت واقعی سفارش را نشان دهید.'],
  },
  unpaid_unresolved: {
    en: ['Failed payment leaves the order open', 'Close the order when the gateway confirms the payment failed.'],
    fa: ['پرداخت ناموفق، سفارش را باز می‌گذارد', 'وقتی درگاه شکست پرداخت را تأیید کرد، سفارش را ببندید.'],
  },
};

export function summarize(lab) {
  const results = [...lab.results.values()];
  const groups = new Map();
  for (const result of results) {
    for (const { rule, severity } of result.findings || []) {
      const key = `${rule}:${severity}`;
      if (!groups.has(key)) groups.set(key, { rule, severity, scenarios: [] });
      groups.get(key).scenarios.push(result.scenario.id);
    }
  }
  const findings = [...groups.values()].sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity) || b.scenarios.length - a.scenarios.length);
  const notRun = {};
  for (const result of results.filter((r) => r.notRun)) notRun[result.notRun] = (notRun[result.notRun] || 0) + 1;
  const ran = results.filter((r) => r.findings);
  return {
    running: Boolean(lab.job?.running),
    seconds: lab.job?.running ? Math.round((Date.now() - lab.job.startedAt) / 1000) : lab.job?.seconds,
    total: lab.job?.total || 0,
    ran: ran.length,
    clean: ran.filter((r) => !r.findings.length).length,
    errors: results.filter((r) => r.error).map((r) => ({ id: r.scenario.id, error: r.error })),
    notRun,
    findings,
    amountCheck: lab.amountCheck,
    notes: lab.setup?.notes || [],
  };
}

export function renderReport(summary, { lang = 'en', excluded = {}, possible = 0 } = {}) {
  const fa = lang === 'fa';
  const t = (en, faText) => (fa ? faText : en);
  const lines = [`# ${t('Pardakht Lab report', 'گزارش آزمایشگاه پرداخت')}`, ''];
  if (summary.running) lines.push(t(`Still running: ${summary.ran} of ${summary.total} scenarios after ${summary.seconds}s. Results so far:`, `هنوز در حال اجراست: ${summary.ran} از ${summary.total} سناریو در ${summary.seconds} ثانیه. نتیجه تا اینجا:`), '');

  const { amountCheck } = summary;
  if (amountCheck && !amountCheck.ok) {
    lines.push(`## ${SEVERITY[lang].critical}: ${t('Wrong amount sent to the gateway', 'مبلغ اشتباه به درگاه رفت')}`, '',
      t(`Expected ${amountCheck.expected} ${amountCheck.unit}, the app sent ${amountCheck.sent}.`, `باید ${amountCheck.expected} ${amountCheck.unit} می‌رفت، برنامه ${amountCheck.sent} فرستاد.`), '');
  }
  for (const { rule, severity, scenarios } of summary.findings) {
    const [title, advice] = RULES[rule][lang];
    lines.push(`## ${SEVERITY[lang][severity]}: ${title}`, '', advice, '',
      `${t('Seen in', 'دیده‌شده در')} ${scenarios.length} ${t('scenarios, for example', 'سناریو، مثلاً')}:`, ...scenarios.slice(0, 5).map((id) => `- \`${id}\``), '');
  }
  if (!summary.findings.length && summary.ran && (!amountCheck || amountCheck.ok)) lines.push(t('No problems found in the scenarios that ran.', 'در سناریوهای اجراشده مشکلی پیدا نشد.'), '');

  lines.push(`## ${t('Coverage', 'پوشش')}`, '',
    `- ${t('Possible scenarios', 'سناریوهای ممکن')}: ${possible}`,
    `- ${t('Selected / ran / clean', 'انتخاب‌شده / اجراشده / بدون مشکل')}: ${summary.total} / ${summary.ran} / ${summary.clean}`);
  for (const [reason, count] of Object.entries(summary.notRun)) lines.push(`- ${t('Not run', 'اجرا نشد')}: ${count} (${reason})`);
  if (summary.errors.length) lines.push(`- ${t('Could not be judged', 'قابل داوری نبود')}: ${summary.errors.length}. ${summary.errors[0].id}: ${summary.errors[0].error}`);
  const impossible = Object.values(excluded).reduce((a, b) => a + b, 0);
  lines.push(`- ${t('Combinations left out because they cannot happen', 'ترکیب‌هایی که رخ‌دادنی نیستند و حذف شدند')}: ${impossible}`);
  for (const note of summary.notes) lines.push(`- ${note}`);
  lines.push('', t('This covers the listed combinations against a simulated gateway. It is not proof that the code has no other payment bugs.', 'این گزارش فقط ترکیب‌های بالا را با یک درگاه شبیه‌سازی‌شده پوشش می‌دهد و ثابت نمی‌کند کد باگ پرداخت دیگری ندارد.'));
  return lines.join('\n');
}
