# Cashfloow for Xero

[![Cashfloow for Xero MCP server](https://mcprush.com/badge/cashfloow-for-xero-mcp/card.svg)](https://mcprush.com/to/cashfloow-for-xero-mcp?ref=badge)

Cash forecasting and receivables analysis for businesses on Xero, as a Claude Desktop extension and an npm package. Free, MIT.

Claude gets finished analyses instead of raw data:

- a 13-week cash forecast with the lowest point and what-if scenarios
- which customers tie up cash and who has become slower to pay
- unpaid invoices and payment time by month
- suppliers, and bills paid well before the due date
- sales forecasts with tested error measures
- possible duplicate invoices and unusual amounts
- VAT and GST deadlines for the UK, Australia, New Zealand and Ireland

Not affiliated with Xero.

## How it works

Cashfloow for Xero has no access to Xero itself. It needs no keys and writes nothing anywhere.

You connect Xero's own connector in Claude (Settings → Connectors → Xero) and install Cashfloow for Xero:

- **Claude Desktop:** download [cashfloow-xero.mcpb](https://github.com/johanschnor/cashfloow-xero/releases/latest/download/cashfloow-xero.mcpb) and double-click it.
- **Claude Code** (Node.js 18+): `claude mcp add cashfloow-xero -- npx -y cashfloow-xero`
- **Other MCP clients:** the command is `npx -y cashfloow-xero`. The client also needs access to Xero's connector. Without Xero, the sample company works.

Tools and answers are in English; `CASHFLOOW_LANG=da` gives Danish.

When you ask about cash, Claude:

1. calls `xero_start_import` with the organisation's name, base currency and country from `get_organisation_info`
2. reads invoices and bills with Xero's `get_invoices` and `get_bills`, page by page, and passes every page on (`xero_add_invoices`, `xero_add_bills`)
3. reads the aged receivables and payables and passes them on (`xero_add_open_items`)
4. optionally passes the cash balance (`get_cash_position` → `xero_set_cash`) and the expenses from the cash-basis profit and loss for the last three full months (`get_profit_and_loss` → `xero_set_costs`)
5. calls the Cashfloow tools with source `xero`

Cashfloow checks everything before it answers:

- each row is checked: dates, amounts, currency and rate, owing not above the total
- a page fetched with other dates than the plan is refused
- the analyses are refused while a page is missing
- the open items must add up to Xero's `total_outstanding` to the cent

`xero_import_status` shows what is still missing.

The history window is 12 months by default (3–36). Without a cash balance the forecast starts at 0. Without the profit and loss, wages and other costs without a bill are not in the forecast. Both cases are stated in the answer.

## VAT

The forecast includes the next VAT payments for:

| Country | Cycle | Due |
|---|---|---|
| United Kingdom | quarterly (staggers can be set) | 1 month and 7 days after the period |
| Australia | quarterly BAS | the 28th of the next month; October–December on 28 February |
| New Zealand | two-monthly (category A or B) | the 28th; March period 7 May, November period 15 January |
| Ireland | two-monthly | the 23rd of the next month |

The amount is the tax on sales minus the tax on purchases in the period, with the rest of the period estimated from the last 12 weeks. That is the accrual basis. Other countries get no VAT in the forecast, and the answer says so.

## Development

The analyses come from the open-source [cashfloow](https://github.com/johanschnor/cashfloow) package on npm, pinned to an exact version in `package.json`.

```bash
npm install
```

```bash
npm run build:mcpb
```

`npm run build:mcpb` writes `dist/cashfloow-xero.mcpb`. Upload it to each release under that name, so https://github.com/johanschnor/cashfloow-xero/releases/latest/download/cashfloow-xero.mcpb always gives the newest version.
