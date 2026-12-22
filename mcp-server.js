#!/usr/bin/env node
// Cashfloow for Xero: the Cashfloow analyses (open source, npm package "cashfloow") on data from Xero.
// It has no Xero login of its own. Claude reads the books with Xero's own connector in Claude (mcp.xero.com)
// and passes them in page by page with the xero_* tools below; lib/xero.js checks every page.
// Free, runs locally over stdio, keeps the data in memory only, and never writes to Xero.
// NOTE: stdout is the MCP channel, so this file must never console.log.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createServer } from "cashfloow/lib/tools.js";
import { analyze } from "cashfloow/lib/analyze.js";
import { loadSample } from "cashfloow/lib/sample.js";
import { tr } from "cashfloow/lib/i18n.js";
import { XeroImport, ImportError } from "./lib/xero.js";

const VERSION = "1.0.1";
if (!process.env.CASHFLOOW_LANG) process.env.CASHFLOOW_LANG = "en"; // English unless the user picks Danish

export const XERO_SOURCE = { id: "xero", en: "xero", name: "Xero",
  da: "data fra Xero, hentet med Xeros egen connector og sendt ind med xero_*-værktøjerne",
  enDesc: "data from Xero, read with Xero's own connector and passed in with the xero_* tools" };

// CASHFLOOW_TODAY (YYYY-MM-DD) fixes "today" for the tests; normally the real date.
const today = () => (/^\d{4}-\d{2}-\d{2}$/.test(process.env.CASHFLOOW_TODAY || "") ? process.env.CASHFLOOW_TODAY : new Date().toISOString().slice(0, 10));
const store = new XeroImport({ tr, today });
const cache = new Map(); // kilde -> { key, result }

async function getAnalysis(kilde = "eksempel") {
  const key = kilde === "xero" ? store.version : 0;
  const hit = cache.get(kilde);
  if (hit && hit.key === key && (kilde === "xero" || Date.now() - hit.at < 10 * 60 * 1000)) return hit.result;
  let data;
  try {
    data = kilde === "xero" ? store.toData() : loadSample();
  } catch (e) {
    if (e instanceof ImportError) throw new Error([e.message, ...e.problems].join(" "));
    throw e;
  }
  const result = analyze(data, kilde === "xero" ? today() : undefined);
  Object.defineProperty(result, "_data", { value: data }); // kept for the forecast, not serialised
  cache.set(kilde, { key, at: Date.now(), result });
  return result;
}

const server = createServer({
  getAnalysis, sources: [XERO_SOURCE], info: { name: "cashfloow-xero", version: VERSION },
  instructions: {
    da: 'Data fra Xero: Cashfloow har ingen adgang til Xero selv. Brug Xeros egen connector til at læse regnskabet og send det ind med xero_start_import og de værktøjer, den nævner, før du bruger kilde "xero". Send siderne præcis som Xero returnerer dem, og send en afvist side igen, rettet. Sig til brugeren, hvis Xeros connector ikke er slået til.',
    en: 'Data from Xero: Cashfloow has no access to Xero itself. Use Xero\'s own connector to read the books and pass them in with xero_start_import and the tools it names, before using source "xero". Send the pages exactly as Xero returns them, and send a refused page again, corrected. Tell the user if Xero\'s connector is not enabled.',
  },
});

// ---------------- The import tools ----------------
const answer = (x) => ({ content: [{ type: "text", text: JSON.stringify(x, null, 2) }] });
function run(fn) {
  try { return answer(fn()); } catch (e) {
    if (e instanceof ImportError) return { ...answer({ refused: e.message, problems: e.problems }), isError: true };
    throw e;
  }
}
const imp = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const date = z.string().describe("YYYY-MM-DD");

const docRow = z.object({
  no: z.string().describe(tr("invoice_number eller bill_number (kan være tom for regninger)", "invoice_number or bill_number (may be empty for bills)")),
  contact: z.string().describe("contact.name"),
  date: date.describe(tr("invoice_date eller bill_date", "invoice_date or bill_date")),
  due: date.describe("due_date"),
  total: z.number().describe("amount_total"),
  credited: z.number().optional().describe("amount_credited (0 if missing)"),
  owing: z.number().describe("amount_due"),
  paid_on: z.string().nullable().describe("fully_paid_on_date, or null"),
  tax: z.number().optional().describe("amount_tax"),
  currency: z.string().optional().describe(tr("currency_code, udelades når den er grundvalutaen", "currency_code, omit when it is the base currency")),
  rate: z.number().nullable().optional().describe(tr("currency_rate, skal med når currency ikke er grundvalutaen", "currency_rate, needed when currency is not the base currency")),
}).strict();
const docPage = {
  issued_date_start: date.describe(tr("Den issued_date_start, siden blev hentet med (fra xero_start_import)", "The issued_date_start the page was fetched with (from xero_start_import)")),
  page: z.number().int().min(1).describe("page"),
  total_pages: z.number().int().min(0).describe("total_page_count"),
  total_items: z.number().int().min(0).optional().describe("total_item_count"),
  rows: z.array(docRow).max(200).describe(tr("Alle rækker på siden, en pr. dokument", "Every row on the page, one per document")),
};
const openRow = z.object({
  no: z.string().nullable().optional().describe(tr("document_number for åbne fakturaer, document_reference for åbne regninger; null hvis tom", "document_number for open invoices, document_reference for open bills; null when empty")),
  contact: z.string().describe("contact.name"),
  date: date.describe("document_date"),
  due: date.describe("due_date"),
  owing: z.number().describe("total"),
}).strict();

server.registerTool("xero_start_import", {
  title: tr("Start Xero-import", "Start Xero import"),
  description: tr(
    "Start (eller start forfra) importen af en Xero-organisation. Hent først organisation_id med Xeros get_connected_organisations og oplysningerne med get_organisation_info. Svaret siger præcis, hvilke Xero-værktøjer der skal kaldes, med hvilke datoer, og hvor siderne skal sendes hen.",
    "Start (or restart) the import of a Xero organisation. First get the organisation_id with Xero's get_connected_organisations and the details with get_organisation_info. The answer says exactly which Xero tools to call, with which dates, and where to send the pages."),
  inputSchema: {
    name: z.string().describe("name"),
    base_currency: z.string().describe("base_currency"),
    country: z.string().describe(tr("country (landekode, fx GB)", "country (country code, e.g. GB)")),
    months: z.number().int().min(3).max(36).default(12).describe(tr("Måneder historik. 12 giver betalingsvaner og salgsprognose; flere giver bedre sæson, men flere kald.",
      "Months of history. 12 gives payment habits and a sales forecast; more gives better seasonality but more calls.")),
    vat_period_end_month: z.number().int().min(1).max(12).optional().describe(tr("Valgfri: en måned, hvor en moms-/GST-periode slutter (UK-stagger, NZ-kategori), hvis brugeren ved det.",
      "Optional: a month in which a VAT/GST period ends (UK stagger, NZ category), if the user knows it.")),
  },
  annotations: imp,
}, async (a) => run(() => store.start(a)));

server.registerTool("xero_add_invoices", {
  title: tr("Tilføj fakturaer fra Xero", "Add invoices from Xero"),
  description: tr("Én side fra Xeros get_invoices. Kopiér felterne uændret; send alle sider.", "One page from Xero's get_invoices. Copy the fields unchanged; send every page."),
  inputSchema: docPage, annotations: imp,
}, async (a) => run(() => store.addDocuments("invoices", a)));

server.registerTool("xero_add_bills", {
  title: tr("Tilføj regninger fra Xero", "Add bills from Xero"),
  description: tr("Én side fra Xeros get_bills. Kopiér felterne uændret; send alle sider.", "One page from Xero's get_bills. Copy the fields unchanged; send every page."),
  inputSchema: docPage, annotations: imp,
}, async (a) => run(() => store.addDocuments("bills", a)));

server.registerTool("xero_add_open_items", {
  title: tr("Tilføj åbne poster fra Xero", "Add open items from Xero"),
  description: tr(
    "Én side fra Xeros get_aged_receivables (kind receivables) eller get_aged_payables (kind payables): rækkerne i aged_receivables/aged_payables. Rækkerne skal summe til total_outstanding.",
    "One page from Xero's get_aged_receivables (kind receivables) or get_aged_payables (kind payables): the rows in aged_receivables/aged_payables. The rows must add up to total_outstanding."),
  inputSchema: {
    kind: z.enum(["receivables", "payables"]),
    page: z.number().int().min(1).describe(tr("1 for første side, 2 for siden fra next_cursor osv.", "1 for the first page, 2 for the page from next_cursor, etc.")),
    last_page: z.boolean().describe(tr("true når next_cursor er null", "true when next_cursor is null")),
    total_outstanding: z.number().describe("total_outstanding"),
    rows: z.array(openRow).max(200),
  },
  annotations: imp,
}, async ({ kind, ...a }) => run(() => store.addOpenItems(kind, a)));

server.registerTool("xero_set_cash", {
  title: tr("Kassebeholdning fra Xero", "Cash balance from Xero"),
  description: tr("cash_balance fra Xeros get_cash_position (startsaldo i prognosen).", "cash_balance from Xero's get_cash_position (the forecast's opening balance)."),
  inputSchema: { cash_balance: z.number(), as_of_date: date.optional().describe("snapshot_date") },
  annotations: imp,
}, async (a) => run(() => store.setCash(a)));

server.registerTool("xero_set_costs", {
  title: tr("Udgifter fra Xeros resultatopgørelse", "Costs from Xero's profit and loss"),
  description: tr(
    "Udgifterne efter kasseprincippet i Xeros get_profit_and_loss (accounting_basis CASH) for de datoer, xero_start_import angav: vareforbrug plus driftsomkostninger, uden afskrivninger. Bruges til løn og andre udgifter uden regning.",
    "The cash-basis expenses in Xero's get_profit_and_loss (accounting_basis CASH) for the dates xero_start_import gave: cost of sales plus operating expenses, without depreciation. Used for wages and other costs without a bill."),
  inputSchema: { start_date: date, end_date: date, total_expenses: z.number() },
  annotations: imp,
}, async (a) => run(() => store.setCosts(a)));

server.registerTool("xero_import_status", {
  title: tr("Status for Xero-import", "Xero import status"),
  description: tr("Hvad der er hentet fra Xero, og hvad der mangler, før kilde \"xero\" kan bruges.", "What has been loaded from Xero and what is missing before source \"xero\" can be used."),
  inputSchema: {}, annotations: { readOnlyHint: true, openWorldHint: false },
}, async () => run(() => store.status()));

await server.connect(new StdioServerTransport());
