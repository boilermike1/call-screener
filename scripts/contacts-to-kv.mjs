#!/usr/bin/env node
// Turns a contacts export (.vcf) into the list of phone numbers the screener
// treats as "known". Only phone numbers are kept: no names, emails or addresses.
//
//   1. In the Contacts app: select all, then File > Export > Export vCard.
//   2. node scripts/contacts-to-kv.mjs /path/to/contacts.vcf           (personal line)
//      node scripts/contacts-to-kv.mjs /path/to/contacts.vcf work      (another line)
//   3. npx wrangler kv bulk put contacts.json --binding CALLS --remote
//
// contacts.json and *.vcf are git-ignored. Delete both when you're done.

import { readFileSync, writeFileSync } from "node:fs";

const input = process.argv[2];
const line = process.argv[3] || "personal";
if (!input) {
  console.error("Usage: node scripts/contacts-to-kv.mjs /path/to/contacts.vcf [line]");
  process.exit(1);
}

function normalize(raw) {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10) return "+1" + digits;
  if (digits.length === 11 && digits.startsWith("1")) return "+" + digits;
  return digits.length >= 8 ? "+" + digits : "";
}

const numbers = new Set();
for (const row of readFileSync(input, "utf8").split(/\r?\n/)) {
  // vCard phone lines look like "TEL;type=CELL:(312) 555-0100" or "item1.TEL:+1312..."
  const match = row.match(/^(?:item\d+\.)?TEL[^:]*:(.+)$/i);
  if (!match) continue;
  const number = normalize(match[1]);
  if (number) numbers.add(number);
}

const entries = [...numbers].sort().map((number) => ({ key: `contact:${line}:${number}`, value: "1" }));
writeFileSync("contacts.json", JSON.stringify(entries, null, 1));
console.log(`Wrote ${entries.length} phone numbers for the "${line}" line to contacts.json`);
