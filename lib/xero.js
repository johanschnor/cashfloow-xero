// The Xero import. Cashfloow for Xero has no access to Xero itself: Claude reads the data with Xero's own
// connector (mcp.xero.com) and sends it here page by page. This module checks every page, keeps track of what
// is still missing, and turns the result into the data shape the Cashfloow analyses use (see
// cashfloow/lib/analyze.js), the same shape loadFromBilly() and loadFromEconomic() return.
//
// What is checked, so a page Claude copied wrong is refused instead of analysed:
// - every row: dates, amounts, that what is owed is not more than the total, a rate for foreign currency;
// - every list: the window it was fetched for, that all pages arrived, and the item count Xero reported;
// - the open items: the rows add up to the total outstanding in Xero's aged receivables and payables reports.
// Amounts are converted to the base currency with the document's own rate (amount / currency_rate).

import { kr, setCurrency } from "cashfloow/lib/i18n.js";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY = 86400000;
const t = (d) => Date.parse(d + "T00:00:00Z");
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const r2 = (x) => Math.round(x * 100) / 100;
const sum = (xs, f = (x) => x) => xs.reduce((s, x) => s + f(x), 0);

export const COUNTRY_NAMES = {
  GB: "United Kingdom", AU: "Australia", NZ: "New Zealand", IE: "Ireland", US: "United States", CA: "Canada",
  ZA: "South Africa", SG: "Singapore", HK: "Hong Kong", DK: "Denmark", DE: "Germany", NL: "Netherlands",
  FR: "France", ES: "Spain", SE: "Sweden", NO: "Norway", MY: "Malaysia", PH: "Philippines",
};

export class ImportError extends Error {
  constructor(message, problems = []) { super(message); this.problems = problems; }
}

// tr is passed in so this module has no language state of its own.
export class XeroImport {
  constructor({ tr = (da, en) => en, today = () => iso(Date.now()) } = {}) {
    this.tr = tr;
    this.today = today;
    this.version = 0;
    this.org = null;
  }

  // ---------- 1. Start: organisation, window, what to fetch ----------
  start({ name, base_currency, country, months = 12, vat_period_end_month = null }) {
    const tr = this.tr;
    const problems = [];
    if (!name || !String(name).trim()) problems.push(tr("name mangler", "name is missing"));
    if (!/^[A-Z]{3}$/i.test(String(base_currency || ""))) problems.push(tr("base_currency skal være en valutakode på 3 bogstaver, fx GBP", "base_currency must be a 3-letter currency code, e.g. GBP"));
    if (!/^[A-Z]{2}$/i.test(String(country || ""))) problems.push(tr("country skal være en landekode på 2 bogstaver, fx GB", "country must be a 2-letter country code, e.g. GB"));
    const m = Math.round(Number(months));
    if (!(m >= 3 && m <= 36)) problems.push(tr("months skal være mellem 3 og 36", "months must be between 3 and 36"));
    if (vat_period_end_month != null && !(Number.isInteger(vat_period_end_month) && vat_period_end_month >= 1 && vat_period_end_month <= 12))
      problems.push(tr("vat_period_end_month skal være 1-12", "vat_period_end_month must be 1-12"));
    if (problems.length) throw new ImportError(tr("Organisationen kunne ikke startes.", "The organisation could not be started."), problems);

    const today = this.today();
    const d = new Date(t(today));
    const windowStart = iso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - m, 1));
    const code = String(country).toUpperCase() === "UK" ? "GB" : String(country).toUpperCase();
    this.org = { name: String(name).trim(), currency: String(base_currency).toUpperCase(), country: code, months: m, windowStart, today, vatPeriodEndMonth: vat_period_end_month };
    this.docs = { invoices: newList(), bills: newList() };
    this.open = { receivables: newOpen(), payables: newOpen() };
    this.cash = null;
    this.costs = null;
    this.version++;
    return this.plan();
  }

  plan() {
    const tr = this.tr, o = this.org;
    const lastMonthEnd = iso(Date.UTC(new Date(t(o.today)).getUTCFullYear(), new Date(t(o.today)).getUTCMonth(), 0));
    const threeMonthsStart = iso(Date.UTC(new Date(t(o.today)).getUTCFullYear(), new Date(t(o.today)).getUTCMonth() - 3, 1));
    this.costWindow = { start: threeMonthsStart, end: lastMonthEnd };
    return {
      organisation: o.name, base_currency: o.currency, country: o.country, window_start: o.windowStart,
      steps: [
        tr(`Kald Xeros get_invoices med issued_date_start ${o.windowStart} (ingen status, ingen andre datoer). Send hver side til xero_add_invoices med page, total_pages (total_page_count) og total_items (total_item_count). Hent alle sider.`,
          `Call Xero's get_invoices with issued_date_start ${o.windowStart} (no status, no other dates). Send each page to xero_add_invoices with page, total_pages (total_page_count) and total_items (total_item_count). Fetch every page.`),
        tr(`Kald Xeros get_bills på samme måde (issued_date_start ${o.windowStart}) og send hver side til xero_add_bills.`,
          `Call Xero's get_bills the same way (issued_date_start ${o.windowStart}) and send each page to xero_add_bills.`),
        tr("Kald Xeros get_aged_receivables uden dato og følg next_cursor til den er null. Send hver side til xero_add_open_items med kind receivables og total_outstanding fra rapporten.",
          "Call Xero's get_aged_receivables with no date and follow next_cursor until it is null. Send each page to xero_add_open_items with kind receivables and total_outstanding from the report."),
        tr("Gør det samme med get_aged_payables (kind payables).", "Do the same with get_aged_payables (kind payables)."),
        tr("Kald Xeros get_cash_position og send cash_balance til xero_set_cash.", "Call Xero's get_cash_position and send cash_balance to xero_set_cash."),
        tr(`Kald Xeros get_profit_and_loss med start_date ${threeMonthsStart}, end_date ${lastMonthEnd} og accounting_basis CASH. Send summen af vareforbrug og driftsomkostninger (uden afskrivninger) til xero_set_costs.`,
          `Call Xero's get_profit_and_loss with start_date ${threeMonthsStart}, end_date ${lastMonthEnd} and accounting_basis CASH. Send total cost of sales plus total operating expenses (without depreciation) to xero_set_costs.`),
        tr("Afviser Xero en dato som for gammel, så start forfra med færre måneder.", "If Xero refuses a date as too old, start again with fewer months."),
        tr('Brug derefter Cashfloows værktøjer med kilde "xero". xero_import_status viser, hvad der mangler.',
          'Then use the Cashfloow tools with source "xero". xero_import_status shows what is missing.'),
      ],
    };
  }

  requireStarted() {
    if (!this.org) throw new ImportError(this.tr(
      "Importen er ikke startet. Kald Xeros get_connected_organisations og get_organisation_info, og derefter xero_start_import.",
      "The import has not been started. Call Xero's get_connected_organisations and get_organisation_info, then xero_start_import."));
  }

  // ---------- 2. Invoices and bills, page by page ----------
  addDocuments(kind, { issued_date_start, page, total_pages, total_items, rows }) {
    this.requireStarted();
    const tr = this.tr, list = this.docs[kind];
    const what = kind === "invoices" ? tr("fakturaer", "invoices") : tr("regninger", "bills");
    const problems = [];
    if (issued_date_start !== this.org.windowStart) problems.push(tr(
      `issued_date_start er ${issued_date_start}, men importen bruger ${this.org.windowStart}. Hent siden igen med issued_date_start ${this.org.windowStart}.`,
      `issued_date_start is ${issued_date_start}, but the import uses ${this.org.windowStart}. Fetch the page again with issued_date_start ${this.org.windowStart}.`));
    if (!(Number.isInteger(page) && page >= 1)) problems.push(tr("page skal være 1 eller mere", "page must be 1 or more"));
    if (!(Number.isInteger(total_pages) && total_pages >= 0)) problems.push(tr("total_pages mangler", "total_pages is missing"));
    if (Number.isInteger(page) && Number.isInteger(total_pages) && total_pages > 0 && page > total_pages) problems.push(tr(`page ${page} er større end total_pages ${total_pages}`, `page ${page} is beyond total_pages ${total_pages}`));
    if (list.totalPages != null && total_pages !== list.totalPages) problems.push(tr(
      `total_pages var ${list.totalPages} på en tidligere side og er nu ${total_pages}. Start ${what} forfra med side 1.`,
      `total_pages was ${list.totalPages} on an earlier page and is now ${total_pages}. Start the ${what} again from page 1.`));
    if (!Array.isArray(rows)) problems.push(tr("rows mangler", "rows is missing"));
    else rows.forEach((row, i) => problems.push(...this.checkDoc(row, i, kind)));
    if (problems.length) throw new ImportError(tr(`Side ${page} med ${what} blev afvist. Ret og send den igen.`, `Page ${page} of ${what} was refused. Correct it and send it again.`), problems);

    if (list.totalPages == null) { list.totalPages = total_pages; list.totalItems = total_items ?? null; }
    list.pages.set(page, rows.map((row) => this.normDoc(row)));
    this.version++;
    const have = [...list.pages.keys()].sort((a, b) => a - b);
    const missing = [];
    for (let p = 1; p <= list.totalPages; p++) if (!list.pages.has(p)) missing.push(p);
    return {
      [kind]: sum([...list.pages.values()], (r) => r.length), pages_received: have, pages_missing: missing,
      complete: missing.length === 0,
      ...(missing.length === 0 ? this.countCheck(list, what) : {}),
    };
  }

  countCheck(list, what) {
    const n = sum([...list.pages.values()], (r) => r.length);
    if (list.totalItems == null || n === list.totalItems) return {};
    return { warning: this.tr(`Xero meldte ${list.totalItems} ${what}, men der er modtaget ${n}. Tjek om en side mangler rækker.`,
      `Xero reported ${list.totalItems} ${what}, but ${n} were received. Check whether a page is missing rows.`) };
  }

  checkDoc(row, i, kind) {
    const tr = this.tr, p = [];
    const at = tr(`række ${i + 1}`, `row ${i + 1}`) + (row && row.no ? ` (${row.no})` : "");
    if (!row || typeof row !== "object") return [`${at}: ${tr("ikke et objekt", "not an object")}`];
    if (typeof row.contact !== "string" || !row.contact.trim()) p.push(`${at}: ${tr("contact mangler", "contact is missing")}`);
    if (kind === "invoices" && (typeof row.no !== "string" || !row.no.trim())) p.push(`${at}: ${tr("no (invoice_number) mangler", "no (invoice_number) is missing")}`);
    for (const k of ["date", "due"]) if (!DATE.test(String(row[k] || "")) || Number.isNaN(t(row[k]))) p.push(`${at}: ${k} ${tr("skal være ÅÅÅÅ-MM-DD", "must be YYYY-MM-DD")}`);
    if (row.paid_on != null && (!DATE.test(String(row.paid_on)) || Number.isNaN(t(row.paid_on)))) p.push(`${at}: paid_on ${tr("skal være ÅÅÅÅ-MM-DD eller null", "must be YYYY-MM-DD or null")}`);
    const num = (k, opt) => { const v = row[k]; if (v == null && opt) return 0; if (typeof v !== "number" || !Number.isFinite(v)) { p.push(`${at}: ${k} ${tr("skal være et tal", "must be a number")}`); return NaN; } return v; };
    const total = num("total"), owing = num("owing"), credited = num("credited", true), tax = num("tax", true);
    if (total < 0) p.push(`${at}: total < 0`);
    if (owing < -0.005) p.push(`${at}: owing < 0`);
    if (credited < 0) p.push(`${at}: credited < 0`);
    if (owing > total - credited + 0.01) p.push(`${at}: ${tr(`owing ${owing} er mere end total minus credited (${r2(total - credited)})`, `owing ${owing} is more than total minus credited (${r2(total - credited)})`)}`);
    if (Math.abs(tax) > total + 0.01) p.push(`${at}: ${tr("tax er større end total", "tax is larger than total")}`);
    const cur = row.currency == null ? this.org.currency : String(row.currency).toUpperCase();
    if (!/^[A-Z]{3}$/.test(cur)) p.push(`${at}: ${tr("currency skal være en kode på 3 bogstaver", "currency must be a 3-letter code")}`);
    else if (cur !== this.org.currency && !(typeof row.rate === "number" && row.rate > 0))
      p.push(`${at}: ${tr(`fakturaen er i ${cur}, så rate (currency_rate) skal med`, `the document is in ${cur}, so rate (currency_rate) is needed`)}`);
    if (row.date && row.date < this.org.windowStart) p.push(`${at}: ${tr(`date ${row.date} er før vinduet (${this.org.windowStart})`, `date ${row.date} is before the window (${this.org.windowStart})`)}`);
    return p;
  }

  normDoc(row) {
    const cur = row.currency == null ? this.org.currency : String(row.currency).toUpperCase();
    const k = cur === this.org.currency ? 1 : 1 / row.rate; // Xero's rate: units of the document's currency per 1 base
    const total = row.total * k, credited = (row.credited || 0) * k, owing = Math.max(0, row.owing) * k;
    const payable = Math.max(0, total - credited);
    const tax = (row.tax || 0) * k * (total > 0 ? payable / total : 0);
    // Xero can hold a payment dated before the document itself (a date typed wrong). Counting it as paid weeks
    // early would skew the payment habits, so the document date is used and the import says so.
    const paidEarly = row.paid_on && row.paid_on < row.date ? row.paid_on : null;
    return { no: String(row.no ?? "").trim(), contact: row.contact.trim(), date: row.date, due: row.due, total: r2(total), payable: r2(payable),
      owing: r2(owing), paid_on: paidEarly ? row.date : row.paid_on || null, ...(paidEarly ? { paidEarly } : {}), tax: r2(tax), foreign: cur !== this.org.currency ? cur : null };
  }

  // ---------- 3. Open items from the aged reports ----------
  addOpenItems(kind, { page, last_page, total_outstanding, rows }) {
    this.requireStarted();
    const tr = this.tr, o = this.open[kind];
    const what = kind === "receivables" ? tr("åbne fakturaer", "open invoices") : tr("åbne regninger", "open bills");
    const problems = [];
    if (!(Number.isInteger(page) && page >= 1)) problems.push(tr("page skal være 1 eller mere", "page must be 1 or more"));
    if (typeof last_page !== "boolean") problems.push(tr("last_page skal være true eller false (true når next_cursor er null)", "last_page must be true or false (true when next_cursor is null)"));
    if (typeof total_outstanding !== "number" || !Number.isFinite(total_outstanding)) problems.push(tr("total_outstanding mangler", "total_outstanding is missing"));
    if (o.totalOutstanding != null && Math.abs(total_outstanding - o.totalOutstanding) > 0.01) problems.push(tr(
      `total_outstanding var ${o.totalOutstanding} på side 1 og er nu ${total_outstanding}. Start forfra med side 1.`,
      `total_outstanding was ${o.totalOutstanding} on page 1 and is now ${total_outstanding}. Start again from page 1.`));
    if (!Array.isArray(rows)) problems.push(tr("rows mangler", "rows is missing"));
    else rows.forEach((row, i) => {
      const at = tr(`række ${i + 1}`, `row ${i + 1}`) + (row && row.no ? ` (${row.no})` : "");
      if (!row || typeof row !== "object") { problems.push(`${at}: ${tr("ikke et objekt", "not an object")}`); return; }
      if (typeof row.contact !== "string" || !row.contact.trim()) problems.push(`${at}: ${tr("contact mangler", "contact is missing")}`);
      for (const k of ["date", "due"]) if (!DATE.test(String(row[k] || ""))) problems.push(`${at}: ${k} ${tr("skal være ÅÅÅÅ-MM-DD", "must be YYYY-MM-DD")}`);
      if (typeof row.owing !== "number" || !Number.isFinite(row.owing)) problems.push(`${at}: ${tr("owing (total) skal være et tal", "owing (total) must be a number")}`);
      if (kind === "receivables" && !String(row.no ?? "").trim()) problems.push(`${at}: ${tr("no (document_number) mangler", "no (document_number) is missing")}`);
    });
    if (problems.length) throw new ImportError(tr(`Side ${page} med ${what} blev afvist. Ret og send den igen.`, `Page ${page} of ${what} was refused. Correct it and send it again.`), problems);

    if (page === 1) { o.pages.clear(); o.lastPage = null; }
    o.totalOutstanding = total_outstanding;
    o.pages.set(page, rows.map((row) => ({ no: String(row.no ?? "").trim(), contact: row.contact.trim(), date: row.date, due: row.due, owing: r2(row.owing) })));
    if (last_page) o.lastPage = page;
    this.version++;
    const res = { rows: sum([...o.pages.values()], (r) => r.length), pages_received: [...o.pages.keys()].sort((a, b) => a - b) };
    const st = this.openState(kind);
    return { ...res, complete: st.complete, ...(st.problem ? { problem: st.problem } : {}) };
  }

  openState(kind) {
    const tr = this.tr, o = this.open[kind];
    if (o.lastPage == null) return { complete: false };
    for (let p = 1; p <= o.lastPage; p++) if (!o.pages.has(p)) return { complete: false, problem: tr(`Side ${p} mangler.`, `Page ${p} is missing.`) };
    const rows = [...o.pages.values()].flat();
    const got = r2(sum(rows, (r) => r.owing));
    const tol = 0.05; // Xero amounts are in cents, so the rows must add up to the cent (a little room for rounding)
    if (Math.abs(got - o.totalOutstanding) > tol) return { complete: false, problem: tr(
      `Rækkerne summer til ${got}, men rapporten siger total_outstanding ${o.totalOutstanding}. En række mangler eller er skrevet forkert af. Send siderne igen fra side 1.`,
      `The rows add up to ${got}, but the report says total_outstanding ${o.totalOutstanding}. A row is missing or was copied wrong. Send the pages again from page 1.`) };
    return { complete: true, rows };
  }

  // ---------- 4. Cash and costs ----------
  setCash({ cash_balance, as_of_date }) {
    this.requireStarted();
    const tr = this.tr;
    if (typeof cash_balance !== "number" || !Number.isFinite(cash_balance)) throw new ImportError(tr("cash_balance skal være et tal.", "cash_balance must be a number."));
    if (as_of_date != null && !DATE.test(String(as_of_date))) throw new ImportError(tr("as_of_date skal være ÅÅÅÅ-MM-DD.", "as_of_date must be YYYY-MM-DD."));
    this.cash = { balance: r2(cash_balance), asOf: as_of_date || this.org.today };
    this.version++;
    return { cash_balance: this.cash.balance, as_of: this.cash.asOf };
  }

  setCosts({ start_date, end_date, total_expenses }) {
    this.requireStarted();
    const tr = this.tr;
    const problems = [];
    if (!DATE.test(String(start_date || "")) || !DATE.test(String(end_date || ""))) problems.push(tr("start_date og end_date skal være ÅÅÅÅ-MM-DD", "start_date and end_date must be YYYY-MM-DD"));
    else if (!(t(end_date) - t(start_date) >= 27 * DAY)) problems.push(tr("Perioden skal være mindst en måned", "The period must be at least a month"));
    if (typeof total_expenses !== "number" || !Number.isFinite(total_expenses) || total_expenses < 0) problems.push(tr("total_expenses skal være et tal på 0 eller mere", "total_expenses must be a number of 0 or more"));
    if (problems.length) throw new ImportError(tr("Udgifterne blev afvist.", "The costs were refused."), problems);
    this.costs = { start: start_date, end: end_date, total: r2(total_expenses) };
    this.version++;
    return { ...this.costs };
  }

  // ---------- Status ----------
  status() {
    const tr = this.tr;
    if (!this.org) return { started: false, ready: false, next: tr("Kald xero_start_import.", "Call xero_start_import.") };
    const missing = [], notes = [];
    for (const [kind, label, tool] of [["invoices", tr("fakturaer", "invoices"), "xero_add_invoices"], ["bills", tr("regninger", "bills"), "xero_add_bills"]]) {
      const l = this.docs[kind];
      if (l.totalPages == null) { missing.push(tr(`${label}: ingen sider endnu (${tool})`, `${label}: no pages yet (${tool})`)); continue; }
      const gone = [];
      for (let p = 1; p <= l.totalPages; p++) if (!l.pages.has(p)) gone.push(p);
      if (gone.length) missing.push(tr(`${label}: side ${gone.join(", ")} mangler`, `${label}: page ${gone.join(", ")} missing`));
      else { const c = this.countCheck(l, label); if (c.warning) notes.push(c.warning); }
    }
    for (const [kind, label] of [["receivables", tr("åbne fakturaer (get_aged_receivables)", "open invoices (get_aged_receivables)")], ["payables", tr("åbne regninger (get_aged_payables)", "open bills (get_aged_payables)")]]) {
      const st = this.openState(kind);
      if (!st.complete) missing.push(`${label}: ${st.problem || (this.open[kind].pages.size ? tr("sidste side mangler (last_page true)", "last page missing (last_page true)") : tr("ingen sider endnu", "no pages yet"))}`);
    }
    if (!this.cash) notes.push(tr("Kassebeholdningen er ikke hentet (xero_set_cash). Prognosen starter så fra 0.", "The cash balance has not been loaded (xero_set_cash). The forecast then starts from 0."));
    if (!this.costs) notes.push(tr("Udgifter uden regning (løn mv.) er ikke hentet (xero_set_costs). De er så ikke med i prognosen.", "Costs without a bill (wages etc.) have not been loaded (xero_set_costs). They are then not in the forecast."));
    const count = (k) => sum([...this.docs[k].pages.values()], (r) => r.length);
    return {
      started: true, ready: missing.length === 0, organisation: this.org.name, base_currency: this.org.currency, country: this.org.country,
      window_start: this.org.windowStart, invoices: count("invoices"), bills: count("bills"),
      cash_balance: this.cash?.balance ?? null, costs_loaded: !!this.costs, missing, notes,
    };
  }

  // ---------- The Cashfloow data shape ----------
  toData() {
    const tr = this.tr;
    const st = this.status();
    if (!st.started) throw new ImportError(tr(
      "Der er ingen Xero-data endnu. Kald xero_start_import med oplysningerne fra Xeros get_organisation_info, og følg trinene.",
      "There is no Xero data yet. Call xero_start_import with the details from Xero's get_organisation_info, and follow the steps."));
    if (!st.ready) throw new ImportError(tr("Xero-importen er ikke færdig.", "The Xero import is not finished."), st.missing);
    const o = this.org;
    const notes = [];
    setCurrency(o.currency); // for the amounts in the notes below; analyze() sets it again

    // Invoices: the window's invoices, with what is open taken from the aged receivables report (the current
    // truth), plus open invoices issued before the window.
    const openInv = this.openState("receivables").rows;
    const openByNo = new Map();
    for (const r of openInv) openByNo.set(r.no, (openByNo.get(r.no) || 0) + r.owing);
    const invoices = [], entries = [];
    const seen = new Set();
    let credited = 0, corrected = 0;
    for (const d of [...this.docs.invoices.pages.values()].flat()) {
      if (seen.has(d.no)) continue; // the same invoice twice (a page sent twice with other numbering)
      seen.add(d.no);
      if (d.payable <= 0.005) { credited++; continue; }
      const open = openByNo.has(d.no) ? openByNo.get(d.no) : 0;
      if (Math.abs(open - d.owing) > 0.01) corrected++;
      openByNo.delete(d.no);
      invoices.push({ number: d.no, date: d.date, dueDate: d.due, amount: d.payable, remainder: r2(open), currency: o.currency, customer: d.contact, tax: d.tax });
      if (open <= 0.01 && d.paid_on) entries.push({ type: "customerPayment", date: d.paid_on, amount: d.payable, customer: d.contact, invoiceNumber: d.no });
    }
    let older = 0;
    for (const r of openInv) {
      if (!openByNo.has(r.no)) continue;
      openByNo.delete(r.no);
      older++;
      invoices.push({ number: r.no || `${r.contact} ${r.date}`, date: r.date, dueDate: r.due, amount: r.owing, remainder: r.owing, currency: o.currency, customer: r.contact });
    }
    if (older) notes.push(tr(`${older} åbne fakturaer er udstedt før ${o.windowStart}; deres oprindelige beløb kendes ikke, kun det udestående.`,
      `${older} open invoices were issued before ${o.windowStart}; only what is outstanding is known, not the original amount.`));
    if (corrected) notes.push(tr(`${corrected} fakturaer har et andet udestående i aldersfordelingen end på fakturalisten; aldersfordelingen er brugt.`,
      `${corrected} invoices have a different outstanding amount in the aged report than in the invoice list; the aged report is used.`));
    if (credited) notes.push(tr(`${credited} fakturaer er krediteret helt og er ikke med.`, `${credited} invoices are fully credited and are left out.`));

    for (const [kind, da, en] of [["invoices", "faktura", "invoice"], ["bills", "regning", "bill"]]) {
      const early = [...this.docs[kind].pages.values()].flat().filter((d) => d.paidEarly);
      if (!early.length) continue;
      const list = early.slice(0, 5).map((d) => `${d.no || "-"} ${d.date} (${tr("betalt", "paid")} ${d.paidEarly})`).join(", ") + (early.length > 5 ? ", …" : "");
      notes.push(tr(`${early.length} ${da}${early.length > 1 ? "er" : ""} er i Xero betalt før ${early.length > 1 ? "deres" : "sin"} egen dato, så datoen er nok skrevet forkert. Dokumentets dato er brugt som betalingsdato: ${list}.`,
        `${early.length} ${en}${early.length > 1 ? "s" : ""} in Xero ${early.length > 1 ? "are" : "is"} paid before ${early.length > 1 ? "their" : "its"} own date, so the date was probably typed wrong. The document date is used as the payment date: ${list}.`));
    }

    // Bills: matched to the aged payables rows on supplier, number and date (bill numbers are not unique in Xero).
    const openBills = this.openState("payables").rows;
    const key = (c, no, date) => `${c}|${no}|${date}`;
    const openByKey = new Map();
    for (const r of openBills) { const k = key(r.contact, r.no, r.date); openByKey.set(k, [...(openByKey.get(k) || []), r.owing]); }
    let bi = 0, olderBills = 0;
    const paidBills = [];
    for (const d of [...this.docs.bills.pages.values()].flat()) {
      if (d.payable <= 0.005) continue;
      const k = key(d.contact, d.no, d.date);
      const q = openByKey.get(k);
      const open = q && q.length ? q.shift() : 0;
      const id = `b${++bi}`;
      entries.push({ type: "supplierInvoice", date: d.date, dueDate: d.due, amount: -d.payable, remainder: -r2(open), currency: o.currency, supplier: d.contact, bill: id, tax: d.tax });
      // Cashfloow works out what is unpaid as the bill minus its payments, so every paid amount needs an entry.
      // Xero gives the date of the full payment only; a part payment is dated on the bill (its real date is unknown).
      const paid = r2(d.payable - open);
      if (paid > 0.01) {
        const full = open <= 0.01;
        entries.push({ type: "supplierPayment", date: full ? d.paid_on || d.due : d.date, amount: paid, supplier: d.contact, bill: id, ...(full && d.paid_on ? {} : { dateUnknown: true }) });
        if (full && d.paid_on) paidBills.push({ ...d, paidOn: d.paid_on });
      }
    }
    for (const [k, rest] of openByKey) {
      for (const owing of rest) {
        const [contact, no, date] = k.split("|");
        const r = openBills.find((x) => x.contact === contact && x.no === no && x.date === date);
        olderBills++;
        entries.push({ type: "supplierInvoice", date, dueDate: r.due, amount: -owing, remainder: -owing, currency: o.currency, supplier: contact, bill: `b${++bi}` });
      }
    }
    if (olderBills) notes.push(tr(`${olderBills} åbne regninger er udstedt før ${o.windowStart}.`, `${olderBills} open bills were issued before ${o.windowStart}.`));

    // Wages and other costs without a bill: the cash-basis expenses in Xero's profit and loss minus the bills
    // paid in the same period (ex tax), as a monthly figure paid on the last business day.
    let fixedCosts = [], fixedCostsNote;
    if (this.costs) {
      const c = this.costs;
      const inP = paidBills.filter((b) => b.paidOn >= c.start && b.paidOn <= c.end);
      const billsNet = r2(sum(inP, (b) => b.payable - b.tax));
      const months = (t(c.end) - t(c.start) + DAY) / (30.44 * DAY);
      const monthly = Math.max(0, (c.total - billsNet) / months);
      if (c.start < o.windowStart) notes.push(tr("Udgiftsperioden begynder før vinduet, så regninger betalt før vinduet er ikke trukket fra.", "The cost period starts before the window, so bills paid before the window are not deducted."));
      if (monthly >= 1) fixedCosts = [{ name: tr("Udgifter uden regning (løn mv.)", "Costs without a bill (wages etc.)"), amount: Math.round(monthly), day: "last-business-day" }];
      fixedCostsNote = tr(
        `Udgifter uden regning (løn, bankgebyrer, kortkøb mv.): skønnet til ${kr(monthly)} om måneden, betalt sidste hverdag. Det er udgifterne efter kasseprincippet i Xeros resultatopgørelse for ${c.start} til ${c.end} (${kr(c.total)}) minus regninger betalt i perioden uden moms (${kr(billsNet)}), delt med ${months.toFixed(1)} måneder.`,
        `Costs without a bill (wages, bank fees, card spend etc.): estimated at ${kr(monthly)} a month, paid on the last business day. That is the cash-basis expenses in Xero's profit and loss for ${c.start} to ${c.end} (${kr(c.total)}) minus bills paid in the period ex tax (${kr(billsNet)}), divided by ${months.toFixed(1)} months.`);
    } else {
      fixedCostsNote = tr("Løn og andre udgifter uden regning er ikke med, fordi resultatopgørelsen ikke er hentet (xero_set_costs).",
        "Wages and other costs without a bill are not included, because the profit and loss has not been loaded (xero_set_costs).");
    }

    const names = (xs) => [...new Set(xs)].sort();
    const customers = names(invoices.map((i) => i.customer)).map((n) => ({ number: n, name: n, country: null }));
    const suppliers = names(entries.filter((e) => e.supplier).map((e) => e.supplier)).map((n) => ({ number: n, name: n, country: null, currency: o.currency }));
    const bank = this.cash
      ? { balance: this.cash.balance, note: tr(`Kassebeholdning i Xero pr. ${this.cash.asOf}`, `Cash balance in Xero as of ${this.cash.asOf}`) }
      : { balance: 0, note: tr("Kassebeholdningen er ikke hentet fra Xero, så startsaldoen er sat til 0", "The cash balance was not loaded from Xero, so the opening balance is set to 0") };

    return {
      company: o.name,
      source: "Xero" + (notes.length ? ` (${notes.join(" ")})` : ""),
      sourceName: "Xero",
      currency: o.currency,
      country: o.country,
      homeCountry: COUNTRY_NAMES[o.country] || o.country,
      vatPeriodEndMonth: o.vatPeriodEndMonth || undefined,
      supplierPaymentsLinked: true,
      invoices,
      customers,
      suppliers,
      entries,
      accounts: [],
      bank,
      fixedCosts,
      fixedCostsNote,
      inventory: { sourceName: "Xero", products: [], lines: [], hasStock: false,
        notes: [tr("Xero-importen har ingen varer eller lager.", "The Xero import has no products or stock.")] },
    };
  }
}

function newList() { return { pages: new Map(), totalPages: null, totalItems: null }; }
function newOpen() { return { pages: new Map(), lastPage: null, totalOutstanding: null }; }
