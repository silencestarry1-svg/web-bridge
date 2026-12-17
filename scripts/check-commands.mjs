#!/usr/bin/env node
/**
 * Command contract validator.
 *
 * Fails the build when a template would break the sandbox exec path:
 *  - non-ASCII / BOM characters inside a command (mangled by ANSI/GBK decoding, and a
 *    leading U+FEFF turns the first statement into `?$ErrorActionPreference`)
 *  - oversized commands (Windows command line budget, 8191 chars via cmd.exe)
 *  - inline base64 blobs ({{b64asset}}) that blow the budget up
 *
 * Usage: node scripts/check-commands.mjs
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATES = join(ROOT, "templates");
const MAX_COMMAND_LENGTH = 7000;

const problems = [];
const rows = [];

const manifest = JSON.parse(readFileSync(join(TEMPLATES, "manifest.json"), "utf8"));

// Prelude must be ASCII and BOM-free so it can be dot-sourced safely
if (manifest.prelude) {
  const preludePath = join(TEMPLATES, manifest.prelude.replace(/^\.\//, ""));
  const raw = readFileSync(preludePath);
  if (raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    problems.push(`prelude ${manifest.prelude}: starts with a UTF-8 BOM`);
  }
  const text = raw.toString("utf8");
  const bad = text.match(/[^\x00-\x7F]/);
  if (bad) {
    const line = text.slice(0, bad.index).split("\n").length;
    problems.push(`prelude ${manifest.prelude}: non-ASCII at line ${line} (${JSON.stringify(text.slice(bad.index, bad.index + 12))})`);
  }
}

const seen = new Set();

for (const group of manifest.groups || []) {
  const file = join(TEMPLATES, group.file.replace(/^\.\//, ""));
  let pack;
  try {
    pack = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    problems.push(`${group.file}: invalid JSON (${err.message})`);
    continue;
  }

  for (const tpl of pack.templates || []) {
    const label = `${group.id}/${tpl.id}`;

    if (!tpl.id || !tpl.command) {
      problems.push(`${label}: missing id or command`);
      continue;
    }
    if (seen.has(tpl.id)) {
      problems.push(`${label}: duplicate template id`);
    }
    seen.add(tpl.id);

    const cmd = String(tpl.command);

    if (/\{\{\s*b64asset\s*:/.test(cmd)) {
      problems.push(`${label}: uses {{b64asset}} (inline blob); use {{url:scripts/xxx}} instead`);
    }

    // Pure-frontend templates (api: "frontend") never go through PowerShell / 59997:
    // their `command` is only a human-readable action description, so skip ASCII & length rules.
    if (tpl.api === "frontend" || tpl.api === "browser") {
      rows.push({ label, chars: cmd.length, prelude: false, frontend: true });
      continue;
    }

    // Simulate compilation with default values to catch CJK leaking in via defaults
    let compiled = cmd;
    const params = Array.isArray(tpl.params) ? tpl.params : [];
    for (const p of params) {
      const def = Array.isArray(p.default) ? p.default.join(",") : p.default !== undefined ? String(p.default) : "";
      const rawVal = p.type === "checklist" || p.type === "multiselect" ? `'${def}'` : def;
      compiled = compiled
        .replace(new RegExp(`\\{\\{\\s*ps\\s*:\\s*${p.key}\\s*\\}\\}`, "g"), `'${def}'`)
        .replace(new RegExp(`\\{\\{\\s*num\\s*:\\s*${p.key}\\s*\\}\\}`, "g"), def || "0")
        .replace(new RegExp(`\\{\\{\\s*b64\\s*:\\s*${p.key}\\s*\\}\\}`, "g"), "B64")
        .replace(new RegExp(`\\{\\{\\s*${p.key}\\s*\\}\\}`, "g"), rawVal);
    }
    compiled = compiled
      .replace(/\{\{\s*url\s*:[^}]+\}\}/g, "https://cdn.example/x")
      .replace(/\{\{\s*\w+\s*:[^}]+\}\}/g, "X");

    const preludeBudget = tpl.usePrelude ? 320 : 0;
    const total = compiled.length + preludeBudget;

    rows.push({ label, chars: total, prelude: Boolean(tpl.usePrelude) });

    const bad = cmd.match(/[^\x00-\x7F]/);
    if (bad) {
      const snippet = cmd.slice(Math.max(0, bad.index - 20), bad.index + 20);
      problems.push(`${label}: command contains non-ASCII ${JSON.stringify(bad[0])} -> ...${snippet}...`);
    }
    if (/^\uFEFF/.test(cmd)) {
      problems.push(`${label}: command starts with a BOM`);
    }
    if (total > MAX_COMMAND_LENGTH) {
      problems.push(`${label}: compiled length ${total} > ${MAX_COMMAND_LENGTH}`);
    }
    if (/\{\{/.test(compiled)) {
      problems.push(`${label}: unresolved placeholder left after compile: ${compiled.match(/\{\{[^}]*\}\}/)[0]}`);
    }
  }
}

rows.sort((a, b) => b.chars - a.chars);
console.log("template".padEnd(46) + "chars".padStart(7) + "  prelude");
for (const r of rows) {
  console.log(r.label.padEnd(46) + String(r.chars).padStart(7) + "  " + (r.prelude ? "yes" : "-"));
}

if (problems.length) {
  console.error(`\n${problems.length} problem(s):`);
  for (const p of problems) console.error("  - " + p);
  process.exit(1);
}

console.log(`\nOK: ${rows.length} templates, all ASCII, all under ${MAX_COMMAND_LENGTH} chars.`);
