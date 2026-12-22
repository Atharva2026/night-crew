# Night log plan

Problem: a night is named by its date (`--date`, `state/night-<date>.json`), but `RunLogger` named its files by the UTC clock of each line. Run #2 (`--date 2026-12-23`, started about 16:00Z on 2026-12-22) would have appended its first eight hours to Run #1's committed `runs/2026-12-22.jsonl`, and `loadNight` for 2026-12-23 would have missed them.

Fix:
1. `RunLogger(dir, now, night?)`: with a night date every line goes to `runs/<night>.log` and `.jsonl`, past midnight too. Without it nothing changes. Record `time` stays the real UTC time.
2. `src/cli.ts`: the night's date is resolved first (`--date`, else the running night for a shift, else today's UTC date), then the logger is built with it. `report` does the same (without `--date` it takes the running night). fix-one and dry runs use their own `day` too, so they never write into another night's file and the report of a fix-one reads what it wrote.
3. `src/report/load.ts`: the loader still reads an old night split by the clock (the leading records of the next day's file stamped after that day's midnight), but never the next night's records: a night that ended takes only its trailing reporter lines (or a restart of the same night) from the next file. Torn lines of the other file count only when it was used.
4. Audit of other clock-derived names: guard (`guard-<date>.json`), health, night state, baseline `day`, thread ids, lock (`date`), snapshot and report names all use the night's date; "last night" is the newest snapshot dated before the night. The guard's clock and budget start fresh because its file is new. Nothing else needed a change.

Tests (`test/night-log.test.ts`): a night dated 2026-12-23 started at 2026-12-22T16:00Z writes only to its own files and leaves `runs/2026-12-22.jsonl` byte-identical, with a fresh guard clock and budget; a restart without `--date` after midnight UTC continues the same files; the report covers first to last record and compares with 2026-12-22; an old split night and neighbouring nights load correctly.
