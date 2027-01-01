/*
 * AnyPort — Anything → Replit migration pack builder.
 * 100% local: this file runs in the user's browser (or in Node for tests).
 * No file, and above all no secret value, ever leaves the machine.
 * Secret VALUES are only written into the clearly-labelled private output
 * files the user downloads for themselves — never into the report.
 */
(function (global) {
  'use strict';

  // ---------- .env parsing ----------
  function parseEnvFile(text) {
    var out = new Map();
    text.split(/\r?\n/).forEach(function (line) {
      var t = line.trim();
      if (!t || t.charAt(0) === '#') return;
      if (t.indexOf('export ') === 0) t = t.slice(7);
      var eq = t.indexOf('=');
      if (eq < 1) return;
      var key = t.slice(0, eq).trim();
      var val = t.slice(eq + 1).trim();
      if ((val.charAt(0) === '"' && val.charAt(val.length - 1) === '"') ||
          (val.charAt(0) === "'" && val.charAt(val.length - 1) === "'")) {
        val = val.slice(1, -1);
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out.set(key, val);
    });
    return out;
  }

  // ---------- SQL dump parsing (pg_dump plain format: COPY and/or INSERT) ----------
  function countInsertTuples(valuesPart) {
    // Count top-level (...) groups in a VALUES list, respecting '...' strings.
    var count = 0, depth = 0, inStr = false, i, c;
    for (i = 0; i < valuesPart.length; i++) {
      c = valuesPart.charAt(i);
      if (inStr) {
        if (c === "'") {
          if (valuesPart.charAt(i + 1) === "'") i++;
          else inStr = false;
        }
        continue;
      }
      if (c === "'") inStr = true;
      else if (c === '(') { if (depth === 0) count++; depth++; }
      else if (c === ')') depth--;
    }
    return count;
  }

  function parseSqlDump(text) {
    var tables = {}; // name -> {rows, via}
    var createTables = [];
    var indexes = 0, sequences = 0;
    var m;

    var reCreate = /CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:public\.)?"?([A-Za-z0-9_]+)"?/gi;
    while ((m = reCreate.exec(text)) !== null) createTables.push(m[1]);

    indexes = (text.match(/CREATE (?:UNIQUE )?INDEX/gi) || []).length;
    sequences = (text.match(/CREATE SEQUENCE/gi) || []).length;

    // COPY blocks: COPY t (cols) FROM stdin; ...lines... \.
    var lines = text.split(/\r?\n/);
    var i, copyTable = null, copyRows = 0;
    for (i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (copyTable !== null) {
        if (line === '\\.') {
          tables[copyTable] = tables[copyTable] || { rows: 0, via: 'COPY' };
          tables[copyTable].rows += copyRows;
          copyTable = null; copyRows = 0;
        } else copyRows++;
        continue;
      }
      var cm = line.match(/^COPY\s+(?:public\.)?"?([A-Za-z0-9_]+)"?\s*\(/);
      if (cm) { copyTable = cm[1]; copyRows = 0; }
    }

    // INSERT statements (may span lines)
    var reIns = /INSERT INTO\s+(?:public\.)?"?([A-Za-z0-9_]+)"?[\s\S]*?VALUES\s*([\s\S]*?);\s*(?:\n|$)/gi;
    while ((m = reIns.exec(text)) !== null) {
      var name = m[1];
      tables[name] = tables[name] || { rows: 0, via: 'INSERT' };
      tables[name].rows += countInsertTuples(m[2]);
    }

    var totalRows = 0;
    Object.keys(tables).forEach(function (k) { totalRows += tables[k].rows; });
    return {
      tables: tables,
      totalRows: totalRows,
      createTables: createTables,
      indexes: indexes,
      sequences: sequences,
      bytes: text.length
    };
  }

  // ---------- code scanning ----------
  var FLAG_PATTERNS = [
    { id: 'created.app URL', re: /[a-z0-9-]+\.created\.app/g, why: 'Hard-coded Anything address — will die on Jan 4, 2027. Point it at your Replit address.' },
    { id: 'create.xyz / createanything.com', re: /create\.xyz|createanything\.com/g, why: 'Reference to Anything/Create platform domains.' },
    { id: 'api.anything.com', re: /api\.anything\.com/g, why: 'Calls to Anything platform API — no equivalent on Replit, needs a replacement.' },
    { id: '/integrations/', re: /\/integrations\//g, why: 'Anything integration endpoints (AI, auth…) — not part of your code, must be replaced.' },
    { id: '__create / _create', re: /__create|\/_create\//g, why: 'Anything runtime helpers (incl. the upload endpoint /_create/api/upload/) — not in the export, must be replaced.' },
    { id: '@neondatabase driver', re: /@neondatabase|neondatabase/g, why: 'Neon serverless driver in the DB helper — works with Replit Postgres only after re-pointing DATABASE_URL; a plain `pg` helper is safer.' },
    { id: 'Stripe', re: /stripe/gi, why: 'Stripe is referenced. Anything\'s built-in Stripe setup does NOT carry over — reconnect Stripe on Replit and release the Anything Stripe account LAST.' }
  ];

  function scanCode(fileTexts) {
    var usedKeys = new Set();
    var flags = {}; // pattern id -> {files:Set, count}
    fileTexts.forEach(function (f) {
      var re1 = /process\.env\.([A-Za-z_][A-Za-z0-9_]*)/g, m;
      while ((m = re1.exec(f.text)) !== null) usedKeys.add(m[1]);
      var re2 = /import\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)/g;
      while ((m = re2.exec(f.text)) !== null) usedKeys.add(m[1]);
      FLAG_PATTERNS.forEach(function (p) {
        var matches = f.text.match(p.re);
        if (matches) {
          flags[p.id] = flags[p.id] || { files: new Set(), count: 0, why: p.why };
          flags[p.id].files.add(f.path);
          flags[p.id].count += matches.length;
        }
      });
    });
    return { usedKeys: usedKeys, flags: flags };
  }

  function isTextFile(path) {
    return /\.(ts|tsx|js|jsx|mjs|cjs|json|html|css|md|txt|sql|env|toml|yaml|yml)$/i.test(path) ||
      /(^|\/)\.env(\.|$)/.test(path);
  }

  // ---------- main conversion ----------
  // zip: a JSZip instance of the Anything export.
  // Returns { report, outputs: [{path, content}] , summary }
  async function convert(zip) {
    var paths = Object.keys(zip.files).filter(function (p) { return !zip.files[p].dir; });
    var warnings = [], critical = [];

    function basename(p) { return p.split('/').pop(); }
    function findFiles(pred) { return paths.filter(pred); }

    // Locate SQL dumps
    var prodSqlPath = findFiles(function (p) { return basename(p).toLowerCase() === 'production.sql'; })[0] || null;
    var devSqlPath = findFiles(function (p) { return basename(p).toLowerCase() === 'development.sql'; })[0] || null;

    // Locate env files anywhere in the zip
    var envPaths = findFiles(function (p) { return /^\.env(\..+)?$/.test(basename(p)); });
    var envByName = {}; // '.env.production' -> {path, map}
    for (var e = 0; e < envPaths.length; e++) {
      var ep = envPaths[e];
      envByName[basename(ep)] = { path: ep, map: parseEnvFile(await zip.files[ep].async('string')) };
    }

    // Read code files for scanning (skip huge files & binary & node_modules)
    var codeFiles = [];
    var textPaths = findFiles(function (p) {
      return isTextFile(p) && p.indexOf('node_modules/') === -1 && !/\.sql$/i.test(p);
    });
    for (var t = 0; t < textPaths.length; t++) {
      var tp = textPaths[t];
      try {
        var content = await zip.files[tp].async('string');
        if (content.length < 2000000) codeFiles.push({ path: tp, text: content });
      } catch (err) { /* binary mislabelled — skip */ }
    }
    var scan = scanCode(codeFiles);

    // DB stats
    var prodStats = null, devStats = null;
    if (prodSqlPath) prodStats = parseSqlDump(await zip.files[prodSqlPath].async('string'));
    if (devSqlPath) devStats = parseSqlDump(await zip.files[devSqlPath].async('string'));

    var hasWeb = paths.some(function (p) { return /(^|\/)apps\/web\//.test(p); });
    var hasMobile = paths.some(function (p) { return /(^|\/)apps\/mobile\//.test(p); });
    var assetFiles = findFiles(function (p) {
      return /\.(png|jpe?g|gif|svg|webp|ico|mp4|mp3|pdf|woff2?)$/i.test(p) && p.indexOf('node_modules/') === -1;
    });

    // --- completeness checks (the documented traps) ---
    if (!prodSqlPath) {
      critical.push('NO production.sql found. Your live database is NOT in this export. Anything omits oversized databases with only a note in place. Re-export the database alone (Anything → your project → database viewer → "Export database") before March 4, 2027 — after that it is gone for good.');
    } else if (prodStats.totalRows === 0 && prodStats.createTables.length === 0) {
      critical.push('production.sql is present but appears EMPTY (no tables, no rows). Treat this export as incomplete and re-export the database separately from Anything.');
    } else if (prodStats.totalRows === 0) {
      warnings.push('production.sql defines tables but contains 0 data rows. If your live app had users or content, re-export the database separately — this dump may be structure-only.');
    }
    if (envPaths.length === 0) {
      critical.push('NO .env / secrets files found in this export. If your app uses API keys, they are NOT in this archive (Anything skips secrets when secrets export is not enabled for the account). Check your Anything project settings and re-export, or gather your keys from each provider before March 4, 2027.');
    }
    ['.env.production', '.env.preview', '.env.development'].forEach(function (name) {
      if (!envByName[name] && envPaths.length > 0) warnings.push(name + ' not present in the export (only relevant if your app used that environment).');
    });

    // Secrets cross-check: keys the code reads vs keys in .env.production
    var prodKeys = envByName['.env.production'] ? Array.from(envByName['.env.production'].map.keys()) : [];
    var allEnvKeys = new Set();
    Object.keys(envByName).forEach(function (n) { envByName[n].map.forEach(function (v, k) { allEnvKeys.add(k); }); });
    var missingKeys = Array.from(scan.usedKeys).filter(function (k) { return !allEnvKeys.has(k); }).sort();
    var prodMissing = Array.from(scan.usedKeys).filter(function (k) { return prodKeys.indexOf(k) === -1 && allEnvKeys.has(k); }).sort();
    if (missingKeys.length) warnings.push('Keys read by your code but ABSENT from every exported .env file: ' + missingKeys.join(', ') + '. Your app will break on the features using them until you re-create these keys on Replit.');
    if (prodMissing.length) warnings.push('Keys used by your code, present in some .env file but NOT in .env.production: ' + prodMissing.join(', ') + '. Make sure they exist in Replit Secrets before publishing.');

    // 200 MB Replit limit (rough: sum of uncompressed sizes is an upper bound proxy)
    if (paths.length > 0) {
      // note: real check happens on the produced zip; flag node_modules presence
      var hasNodeModules = paths.some(function (p) { return p.indexOf('node_modules/') !== -1; });
      if (hasNodeModules) warnings.push('node_modules is inside your export. AnyPort removes it from the migration package (Replit reinstalls dependencies) — this also keeps you under Replit\'s 200 MB ZIP limit.');
    }

    var report = {
      generatedAt: new Date().toISOString(),
      filesInExport: paths.length,
      hasWeb: hasWeb,
      hasMobile: hasMobile,
      assetFiles: assetFiles.length,
      production: prodStats ? { path: prodSqlPath, tables: prodStats.tables, totalRows: prodStats.totalRows, tableCount: Object.keys(prodStats.tables).length, createTables: prodStats.createTables, indexes: prodStats.indexes, sequences: prodStats.sequences } : null,
      development: devStats ? { path: devSqlPath, tables: devStats.tables, totalRows: devStats.totalRows, tableCount: Object.keys(devStats.tables).length } : null,
      secrets: {},
      missingKeys: missingKeys,
      prodMissing: prodMissing,
      flags: {},
      warnings: warnings,
      critical: critical
    };
    Object.keys(envByName).forEach(function (n) {
      report.secrets[n] = Array.from(envByName[n].map.keys()).sort();
    });
    Object.keys(scan.flags).forEach(function (id) {
      report.flags[id] = { files: Array.from(scan.flags[id].files).sort(), count: scan.flags[id].count, why: scan.flags[id].why };
    });

    // ---------- build outputs ----------
    var outputs = [];
    function tableLines(stats) {
      if (!stats) return '(none)';
      return Object.keys(stats.tables).sort().map(function (k) {
        return '| ' + k + ' | ' + stats.tables[k].rows + ' |';
      }).join('\n');
    }

    var reportMd = '';
    reportMd += '# AnyPort — Migration verification report\n\n';
    reportMd += 'Generated locally on ' + report.generatedAt + '. No secret values appear in this report — keys are listed by name only.\n\n';
    reportMd += '## Export inventory\n\n';
    reportMd += '- Files in export: ' + report.filesInExport + '\n';
    reportMd += '- Web app (apps/web): ' + (hasWeb ? 'yes' : 'not detected') + '\n';
    reportMd += '- Mobile app (apps/mobile): ' + (hasMobile ? 'yes' : 'no') + '\n';
    reportMd += '- Asset files (images/media/fonts): ' + assetFiles.length + '\n\n';
    reportMd += '## Database — PRODUCTION (your live data)\n\n';
    if (prodStats) {
      reportMd += 'Source: `' + prodSqlPath + '` — ' + Object.keys(prodStats.tables).length + ' tables with data, **' + prodStats.totalRows + ' rows in total**, ' + prodStats.indexes + ' indexes, ' + prodStats.sequences + ' sequences.\n\n';
      reportMd += '| Table | Rows |\n|---|---|\n' + tableLines(prodStats) + '\n\n';
      reportMd += 'After importing into Replit, run `migration-anyport/db/verify-counts.sql` — every count must match this table.\n\n';
    } else reportMd += '**NOT FOUND — see critical issues below.**\n\n';
    reportMd += '## Database — development (test data)\n\n';
    if (devStats) reportMd += 'Source: `' + devSqlPath + '` — ' + Object.keys(devStats.tables).length + ' tables with data, ' + devStats.totalRows + ' rows. You normally do NOT migrate this to production.\n\n';
    else reportMd += 'Not present.\n\n';
    reportMd += '## Secrets (names only)\n\n';
    Object.keys(report.secrets).forEach(function (n) {
      reportMd += '- `' + n + '`: ' + (report.secrets[n].length ? report.secrets[n].join(', ') : '(no keys)') + '\n';
    });
    if (missingKeys.length) reportMd += '\n⚠️ Read by your code but missing from every .env: **' + missingKeys.join(', ') + '**\n';
    if (prodMissing.length) reportMd += '\n⚠️ Used by code, missing from .env.production: **' + prodMissing.join(', ') + '**\n';
    reportMd += '\n## Code warnings\n\n';
    var flagIds = Object.keys(report.flags);
    if (!flagIds.length) reportMd += 'No Anything-specific references detected.\n';
    flagIds.forEach(function (id) {
      var f = report.flags[id];
      reportMd += '- **' + id + '** — ' + f.count + ' occurrence(s) in ' + f.files.length + ' file(s): ' + f.files.slice(0, 8).join(', ') + (f.files.length > 8 ? '…' : '') + '\n  ' + f.why + '\n';
    });
    reportMd += '\n## Critical issues\n\n';
    reportMd += critical.length ? critical.map(function (c) { return '- 🔴 ' + c; }).join('\n') + '\n' : 'None.\n';
    reportMd += '\n## Warnings\n\n';
    reportMd += warnings.length ? warnings.map(function (w) { return '- 🟠 ' + w; }).join('\n') + '\n' : 'None.\n';
    outputs.push({ path: 'migration-anyport/MIGRATION-REPORT.md', content: reportMd });

    // DB pack
    if (prodSqlPath) {
      var prodSql = await zip.files[prodSqlPath].async('string');
      var header = '-- ============================================================\n' +
        '-- AnyPort: production database import for Replit (PostgreSQL)\n' +
        '-- Source: ' + prodSqlPath + ' (Anything export)\n' +
        '-- Tables with data: ' + Object.keys(prodStats.tables).length + ' — total rows: ' + prodStats.totalRows + '\n' +
        '-- Import into your Replit Postgres database, then run verify-counts.sql\n' +
        '-- and compare every number with MIGRATION-REPORT.md.\n' +
        '-- ============================================================\n\n';
      outputs.push({ path: 'migration-anyport/db/production-for-replit.sql', content: header + prodSql });
      var verify = '-- Run AFTER the import. Every count must match MIGRATION-REPORT.md.\n';
      Object.keys(prodStats.tables).sort().forEach(function (k) {
        verify += "SELECT '" + k + "' AS table_name, count(*) AS rows FROM \"" + k + "\";  -- expected: " + prodStats.tables[k].rows + '\n';
      });
      outputs.push({ path: 'migration-anyport/db/verify-counts.sql', content: verify });
    }

    // Secrets pack
    var checklist = '# Secrets checklist — paste these into Replit → Secrets\n\n' +
      'Replit\'s ZIP import does NOT import secret values. For each key below, add it in Replit\'s Secrets panel with the value from the matching `secrets-*.env` file in this folder (those files contain your real values — keep them private, never commit them).\n\n';
    Object.keys(envByName).forEach(function (n) {
      checklist += '## From `' + n + '`\n\n' + Array.from(envByName[n].map.keys()).sort().map(function (k) { return '- [ ] `' + k + '`'; }).join('\n') + '\n\n';
      var body = '# PRIVATE — real secret values from your Anything export (' + n + ').\n# Paste each value into Replit Secrets under the same key name. Never commit this file.\n';
      envByName[n].map.forEach(function (v, k) { body += k + '=' + v + '\n'; });
      var suffix = n.replace(/^\.env\.?/, '');
      outputs.push({ path: 'migration-anyport/secrets/secrets' + (suffix ? '-' + suffix : '') + '.env', content: body });
    });
    if (missingKeys.length) checklist += '## ⚠️ Missing from your export — re-create these\n\n' + missingKeys.map(function (k) { return '- [ ] `' + k + '` (read by your code, absent from every exported .env)'; }).join('\n') + '\n';
    outputs.push({ path: 'migration-anyport/secrets/SECRETS-CHECKLIST.md', content: checklist });

    // Replit Agent prompt
    var prompt = '# Paste this whole prompt into Replit chat after importing the ZIP\n\n' +
      'I migrated this app from Anything (the AI app builder that is shutting down). The ZIP already contains a `migration-anyport/` folder prepared and verified locally. Do the following, in order, and report after each step:\n\n' +
      '1. Install dependencies and configure the run command for the web app in `apps/web` (it is a ' + (hasWeb ? 'Next.js / React app' : 'web app') + ').\n' +
      '2. Create a Replit Postgres (SQL) database. Then import `migration-anyport/db/production-for-replit.sql` into it — completely, including data. This file holds my LIVE production data: ' + (prodStats ? Object.keys(prodStats.tables).length + ' tables, ' + prodStats.totalRows + ' rows' : 'see report') + '.\n' +
      '3. Run `migration-anyport/db/verify-counts.sql` and show me the counts. They must match `migration-anyport/MIGRATION-REPORT.md` exactly. If any table differs, stop and tell me before continuing.\n' +
      '4. Point the app at the new database: update the database helper (`src/app/api/utils/sql.ts` if present) to use the new DATABASE_URL, preferably with the standard `pg` driver instead of the Neon serverless driver.\n' +
      '5. I will paste the secrets listed in `migration-anyport/secrets/SECRETS-CHECKLIST.md` into the Secrets panel myself — list any key the code needs that is still unset, by name only.\n' +
      '6. Search the code for `.created.app`, `create.xyz`, `createanything.com`, `/integrations/` and `__create` and list every place that still depends on Anything\'s platform, with a suggested replacement for each. Do not silently delete features.\n' +
      '7. Run the app, test sign-in and one full read/write flow against the imported data, then tell me it is ready to publish.\n\n' +
      'Important: never print secret values in chat. Anything hosting ends January 4, 2027, so flag anything that blocks publishing today.\n';
    outputs.push({ path: 'migration-anyport/REPLIT-AGENT-PROMPT.md', content: prompt });

    var readme = '# Your AnyPort migration package\n\n' +
      'Built 100% locally in your browser from your Anything export. Nothing was uploaded anywhere.\n\n' +
      '## Do this, in order\n\n' +
      '1. Read `MIGRATION-REPORT.md`. If it lists a 🔴 critical issue (missing database or missing secrets), fix that FIRST by re-exporting from Anything — you can export until **March 4, 2027**, but your app goes offline **January 4, 2027**.\n' +
      '2. Upload THIS package (the ZIP you just downloaded) at replit.com/import → Anything (limit 200 MB; node_modules was stripped, Replit reinstalls it).\n' +
      '3. Paste `REPLIT-AGENT-PROMPT.md` into Replit chat and follow the steps.\n' +
      '4. Add your secrets in Replit → Secrets using `secrets/SECRETS-CHECKLIST.md` (values are in the `secrets-*.env` files — keep them private).\n' +
      '5. Verify the row counts, test sign-in, publish, then connect your custom domain.\n' +
      '6. Payments app? Reconnect Stripe on Replit and release your Anything Stripe account LAST, only after the Replit app is live.\n';
    outputs.push({ path: 'migration-anyport/README.md', content: readme });

    return { report: report, reportMarkdown: reportMd, outputs: outputs };
  }

  var api = { parseEnvFile: parseEnvFile, parseSqlDump: parseSqlDump, scanCode: scanCode, convert: convert };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.AnyPort = api;
})(typeof window !== 'undefined' ? window : globalThis);
