# Task 32 Report — 香蕉模式选项 BananaOptions

- Base: 05bb9a7
- Commit message: `feat(ui): add banana options and brand controls panel`
- Scope: Task 32 (zero-based redesign), Spec §4.3.4

## What changed

- `lib/core/rules.ts`: added frozen `BANANA_FEATURES` (4 feature ids/labels/hints) and frozen `BRAND_FONT_PRESETS` (12 font names), plus the `BananaFeatureId` type. Every array and feature entry is frozen.
- `components/input/BananaOptions.tsx` (new): memoized banana options panel. Full tier renders all feature chips with hints, the two ARIA `switch` controls (透明背景 / SVG 图层) with mutual exclusion, and brand controls (主色 via T27 `ColorField`, 字体 input with `list="banana-brand-fonts"` + 12-option datalist). Basic tier shows only the capability-limited chips and copy. Loading hides nothing; when not loading and `!hasBananaModels`, renders the old model warning with a `/banana-probe` link. Invalid non-empty brand color shows `色值需 #RRGGBB，否则不会下发`; valid colors are normalized by `ColorField`.
- `components/input/GenerateOptions.tsx`: kept T31's `bananaOptions` slot / `bananaSvgLayer` wiring and conditionally disables quality for SVG layer (1K summary). Per T31 review, disabled-only `title` attributes are now conditional: 画幅 title only for GIF, 质量 title only for banana SVG layer; static/banana non-SVG selections have no stale tooltip.
- `tests/core/rules.test.ts`: exact BANANA_FEATURES copy/order, deep-freeze, exact BRAND_FONT_PRESETS list and freeze checks.
- `tests/ui/banana-options.test.tsx` (new, 10 tests): warning/link/loading, full vs basic copy and visibility, chip hints, switch ARIA/copy, bidirectional mutual exclusion, keyboard Enter/Space, color validation wiring, font label/list/datalist and change callback.
- `tests/ui/generate-options.test.tsx`: added slot/disable/summary regression and conditional title assertions.

## TDD / verification

- RED before implementation: `BANANA_FEATURES` / `BRAND_FONT_PRESETS` missing and the BananaOptions test module unresolved. After implementation, test matcher corrections were made for nested warning text and the list-backed font input (combobox accessibility role; queried by label).
- `npx vitest run tests/core/rules.test.ts tests/ui/banana-options.test.tsx tests/ui/generate-options.test.tsx` → **3 files, 56 tests passed** (24 rules + 10 banana-options + 22 generate-options).
- Scoped ESLint over the six owned files → exit 0.
- `npx tsc --noEmit` → exit 0.
- `git diff --check` → exit 0 (CRLF notices only).

## Deviations / notes

- T31 had already shipped the `bananaOptions` / `bananaSvgLayer` prop wiring and slot in `GenerateOptions.tsx`; Task 32 only made the disabled-only titles conditional per the T31 review request and added regression assertions.
- Concurrent edits from other tasks existed in the working tree throughout; only the six owned paths plus this report were staged/committed with `git commit --only`.
