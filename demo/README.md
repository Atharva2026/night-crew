# Demo inputs

Everything `npm run demo` reads lives here.

- `fixture-repo/` is the tiny bundled project (plain JavaScript, no dependencies). Its tests run with `node --test` and pass before and after every fix. It is copied into `.demo/` and never changed in place.
- `rules.json` is the demo's own copy of the rules. It still allows `javascript:S3403` and `javascript:S1848` (the fixture has issues on both), which the shipped `rules.json` no longer does.
- `sonar-issues.json` is a **recorded** SonarQube `api/issues/search` response for the fixture, **not a live one**. Nothing contacts SonarQube; the real Scout parses this file with the same code it uses for a live response.
- `patches/` holds the **recorded** fixes the default demo applies instead of asking a model: `<issue key>.patch` per issue, and `AZ-demo-0003.retry.patch`, the corrected retry for the one first patch (`AZ-demo-0003.patch`) that deliberately breaks a test so the demo shows a real reject, retry and pass.

Run it with `npm run demo`; see "Demo mode" in the main README.
