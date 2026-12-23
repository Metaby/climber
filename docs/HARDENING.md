# Phase 8 — Hardening checklist (stub tests only until live approval)

- [ ] Crash/outage drills: kill sidecar mid-shell, drop the workstation,
      stale sidecar restart — resume from checkpoints (journal stub tests
      cover the checkpoint mechanism; live drills need approval).
- [ ] Security pass: sandbox escape attempts (symlink, absolute path),
      stale approvals, revoked device, concurrent decisions, version skew.
- [ ] Desktop-browser PWA test checklist; screenshot-verified UI on VS Code
      and in the browser.
- [ ] Every acceptance criterion in `MVP-SPEC.md` has a passing test or a
      recorded manual verification.

Open implementation questions are in `docs/GAPS.md`; code carries
`TODO(GAP-…)` markers at each decision point.
