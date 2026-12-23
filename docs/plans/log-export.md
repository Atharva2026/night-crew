# Log export plan

Problem: teams feed the night's log into different systems (plain text, JSON, Parquet), and the reports show UTC times that readers took for local ones.

## Formats (`src/log/`)

- `LOG_FORMAT` / `--log-format`: a comma list of `text`, `jsonl`, `json`, `csv`, `parquet`; default `text,jsonl`. An unknown name fails at start (config load or argument parsing) and lists the valid ones. Files: `runs/<date>.log` (text), `.jsonl`, `.json`, `.csv`, `.parquet`.
- `runs/<date>.jsonl` is the working log (resume, guard and report read it line by line). The export never rewrites it, whatever LOG_FORMAT says; a `jsonl` export into the runs directory is that file. Every other file is written to a temp name and renamed, so a crash cannot leave half a file or touch the working log.
- Records of an export = every readable line of `runs/<date>.jsonl`, in order (a torn line is skipped and counted). Fields and order: `time, agent, target, issueKeys, step, outcome, durationMs, cost, detail, worker, model, tokensIn, tokensOut, openIssues`. Every string goes through the report's `redact` (Sonar token, Discord webhook).
- CSV: RFC 4180 (CRLF, quotes doubled, header row). A text cell whose first character a spreadsheet would run (`= + - @`, tab, CR, also after leading blanks) gets a leading `'`. `issueKeys` is a JSON array text.
- JSON: one array of objects (optional fields omitted when absent). JSONL: one object per line, same as the working log but redacted.
- Parquet: `hyparquet-writer` 0.18.12 (MIT, pure JavaScript, one dependency `hyparquet`, no native build), pinned. Columns: `time` TIMESTAMP_MILLIS (UTC), `agent target step outcome` STRING, `issueKeys` JSON text (a list as a string), `durationMs` INT64, `cost` DOUBLE, `detail worker model` STRING null when absent, `tokensIn tokensOut openIssues` INT64 null when absent.
- `exportLogs` runs each format on its own: a failure of one is returned (and logged by the Reporter as `reporter/log_export` outcome `error`), the others still get written, and nothing throws into the night.

## Where it runs

- `writeReport` (the Reporter) exports first when given `logFormats`, so the report knows the outcome (a "Log export failed" section in "What went wrong" and a "Log files" list), logs the `log_export` and `report_written` lines, then exports once more so the files hold those last lines and equal the final JSONL. Every exit path that writes the report goes through it: end of a shift (also error and stop), the signal handler and `night-crew report`.
- `npm run logs -- --date YYYY-MM-DD --format parquet[,csv...] [--out dir]` converts a past night with the same code, into `--out` (default the runs dir). The working JSONL is never changed.

## HTML "Actual logs"

- A format chooser (Text, JSON, JSONL, CSV, Parquet), "all" or "filtered" records, and a Download button. The script stays one constant (its hash is in the CSP); the records are embedded as `<script type="application/json">` (a data block; `<` escaped), so no log text is ever in the script. The browser formats come from the pure functions in `FORMAT_SCRIPT`, which the tests run and compare byte for byte with the server's exporters.
- Parquet is not made in the browser: the page links `runs/<date>.parquet` when it exists, else shows `npm run logs -- --date <date> --format parquet`. No external assets; works from file://.

## Report time zone

- `REPORT_TIME_ZONE` (IANA name, default the machine's zone, an invalid name fails at start). `src/report/zone.ts` formats with `Intl.DateTimeFormat`. The header and the timeline say "Times are IST (UTC+5:30)" (a daylight-saving change during the night is named with the time it happened), every time shows the date when the zone's day changes, and the HTML gives the UTC time on hover. Logs and exports stay UTC and say so.

## Tests

`test/log-export.test.ts` (round trip of every format against the JSONL, Parquet read back with `@dsnp/parquetjs` and `hyparquet`, hostile text, empty night, torn last line, several formats, export failure, CLI), `test/report-zone.test.ts` (midnight crossing, half-hour zone, DST change, invalid zone), HTML download script tests in the same files.
