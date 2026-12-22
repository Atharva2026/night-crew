# Plan: the night report as a graph, with the full log

Problem: the HTML report's timeline is a row of ticks plus a bullet list cut at 200 events, and the log itself is not in the report. Two additions become the standard format of every night's report (the offline demo uses the same renderer).

## A. Timeline as a graph

- `src/report/milestones.ts` (pure): `classify(record)` turns a record into a milestone (kind, merge key, singular and plural wording, lane) or nothing, and `recordIsProblem(record)` marks the records of the "problems only" filter. Routine steps (checkout, install, lint ok, pushes, ...) are not milestones: they stay in the log.
- `src/report/graph.ts` (pure): `buildGraph(records, { interim })` and `layoutGraph(model)`.
  - Lanes: lane 0 is the shift (start, stop with reason, resume, end, idle polling); one lane per target, in order of first work. A target lane opens at its first node after it was closed and closes at its `target_end` (or at a stop, crash or end of the shift), drawn as a branch and a join.
  - Merging: consecutive milestones of one lane with the same kind and key become one node with a count and a time range. If a night still has more than 60 nodes, merging widens (first across other successes, then across anything but a stop, crash, resume or end). A problem kind never merges with a success kind, and stops, crashes, resumes and ends are never merged.
  - Gaps: a start after an end is a resume and gets a dashed "stopped 1h 16m" edge; a start after a start is a crash plus a resume with a "not running" edge. Idle polling (`night_sleep`) is its own node kind with a dotted "idle ..." edge.
  - Nothing is estimated: every node, count, time and duration comes from records. A night with no milestone but some records gets one info node; no records gets no graph.
- `src/report/render-graph.ts`: HTML for the rows (CSS lines and an inline SVG shape per node, colour plus shape, a legend of the kinds used). Each node is a link to its first record in section B and carries `data-node`.

## B. Actual logs

- `ReportData.log` holds every record of the night (reporter lines excluded as before).
- `src/report/render-log.ts`: a closed `<details>` with one `<li id="rN">` per record: time, agent, target, step, outcome, duration, cost, the full detail in a wrapping `<pre>`, plus `data-agent`, `data-target`, `data-outcome`, `data-problem`, `data-node`. A link to `<date>.jsonl` and "showing X of Y".
- The page script is a static string (no log text in it) with a CSP hash. It only reveals the filter form (search, agent, target, outcome, problems only), filters rows, and highlights the records of a clicked node. Without it the graph and the log are plain readable HTML, and `:target` highlights the linked record.

## Page

- `render-html.ts`: jump links, "What went wrong" stays first, times in UTC (stated once), CSS variables for dark mode, tables scroll sideways at 380px. `escapeHtml` moves to `escape.ts`. The old SVG tick timeline and the 200-event list go.
- Markdown keeps its content and says the HTML has the graph and the full log.

## Tests

`test/graph.test.ts` (merging, widening, gaps, two target lanes, one record, none, crash and resume, layout cells) and `test/report-html.test.ts` (all records present, filter attributes, hostile detail, script is static, size for 1200 records, demo renderer).
