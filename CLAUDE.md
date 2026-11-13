# Overtone: working notes for Claude

Overtone turns any song into stems, readable notation (sheet, chords + lyrics, tabs) and a practice mode with live feedback. Local app: FastAPI backend + React/TypeScript frontend in Chrome.

## Read first
- `docs/spec.md`: the living project spec. **Keep it current:** when behaviour, a contract, the layout or scope changes, update the spec in the same change (status table §11, decision log §12).
- `docs/research-brief.md`: which models and libraries we chose and why. Full report: `docs/research.md`.

## Machine rules (these bite)
- **Always run `. scripts/env.sh` first** in any shell that installs or runs anything. The internal disk has ~14 GB free; env.sh keeps caches, environments and model downloads on this SSD.
- **Quote every path.** The project path contains a space (`/Volumes/Jayanth SSD/Etc/App`).
- The SSD is exFAT: no hardlinks; each small file takes 1 MB on disk. Don't create needless small files or extra environments.
- **One heavy model at a time.** Wrap manual ML runs with `scripts/mlrun <command…>`. Never run two inference jobs in parallel.
- Python: `uv` projects (uv lives in `.tools/bin`). Run as `uv run --project <dir> python -m <module>`. Never use the system `python3` (3.14, no SSL certificates) or Homebrew's.
- Don't touch leftovers from an earlier prototype: `.venv-ml/`, `.venv-desktop/`, `.cache/ml`, `.cache/desktop`, `.cache/tmp`.
- Never name a tracked folder `vendor/` (git-ignored). Vendored code goes in `backend/third_party/`.
- Never write large temp files to `/tmp` or `$TMPDIR` (internal disk). Use the song's folder under `data/` or `.cache/`.

## Contracts
- Data model: `backend/overtone/schema.py` (pydantic) is the source of truth; `frontend/src/score/types.ts` mirrors it; `docs/spec.md` §4 describes it. Change all three together.
- ML tools are isolated uv projects in `backend/tools/<tool>/`, run as subprocesses, speaking JSON Lines on stdout (spec §3.2). Tools emit seconds, never musical ticks.
- The frontend audio engine owns the clock. Sheet cursor, playhead and practice scoring read `engine.getTime()`.

## Commands
- Backend tests: `. scripts/env.sh && uv run --project backend pytest backend/tests -q`
- Frontend: `cd frontend && npm run typecheck && npm test && npm run build`
- Run the app: `./run.sh` (backend on 127.0.0.1:8765, opens Chrome; flags `--no-open --no-build --port N --data-dir DIR`). Dev: `scripts/dev.sh`.
- Models: `scripts/setup.sh [--check] [--tools a,b] [--quality best|fast|all]`.
- Mac app: `desktop/build-mac.sh` (→ /Applications/Overtone.app); check it with `/Applications/Overtone.app/Contents/MacOS/Overtone --self-test` (see desktop/README.md). Rebuild it after changing desktop/; frontend changes are picked up by run.sh on the next app launch.
- Tool tests (one at a time; tests that run models go under mlrun and must never call it themselves):
  `. scripts/env.sh && cd backend/tools/<tool> && "$OVERTONE_ROOT/scripts/mlrun" uv run --project . pytest -q` (add `-m 'not slow'` to skip model runs for separate/harmony/vocals/notes).
- Reclaim AppleDouble space: `scripts/clean-appledouble.sh` (each `._*` file costs 1 MB on this exFAT volume).
- Frontend e2e: build to your own folder with `npx vite build --outDir ../.cache/<name> --emptyOutDir`; Playwright output goes to a per-run folder under `.cache/playwright-results/`. Read each spec file's header for its env vars.

## Style
- UI: dark pro-audio look defined in `frontend/src/theme/tokens.css`; components use tokens, never hard-coded colours. Inspired by Adobe Audition's workspace, but never use Adobe names, logos or assets.
- Personal, non-commercial build: non-commercial model weights are allowed but must be flagged in the spec.
- No git commits unless the user asks. Remote: private GitHub repo `Jayanth-mov/overtone` (SSH, branch `main`).
- Git on this exFAT drive: macOS drops `._*` files into `.git/objects`, which git reports as "garbage found" or "non-monotonic index". Run `scripts/clean-appledouble.sh -q .git` after commits, `git gc` and pulls. Scripts must be marked executable in git (`git update-index --chmod=+x`), because exFAT has no reliable mode bits (`core.fileMode=false`).
