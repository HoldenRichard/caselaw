# never-understate-what-publishes

**Trigger:** Changing how a detector merges, dedupes, names or narrows an outward-facing action (a publish, a CI push, a deploy) or the events and conditions under which it runs.

**Rule:** Merge two findings only when they say the same thing (destination, events, conditions), name a destination from what the job configures, and narrow by a condition only when the whole expression is read; anything not read keeps the wider answer and is quoted. A list of outward actions may over-state, never under-state. Check it with a positive control through the public detector, shaped like a real release workflow with two jobs that publish under different conditions; if the control lists fewer publishes or fewer events than the workflow can run, the change is wrong.

**Origin:** f4d2bfc (v0.5.3), found 2026-12-10 verifying that release: caselaw's own docs/authority-split.md and docs/close-out.md said npm was published only by hand (release.yml:56, really the GitHub Packages job), while the npm-release job publishes on every v* tag push, which is how 0.5.3 reached npm. In src/detect/publishing.js, publishSteps kept one publish per destination per file, name() ignored the job's registry, and narrow() filtered events across ||. Regression: test/unit/publishing.test.js, "caselaw's own release".

**Enforcement:** memory
