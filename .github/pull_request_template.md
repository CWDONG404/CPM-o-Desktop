## What this changes

<!-- Describe the behaviour that changes and why. Link the issue if there is one. -->

## How it was verified

<!-- List commands you ran and checks you performed by hand. Add screenshots for UI changes. -->

- [ ] `pnpm -r test`
- [ ] `pnpm lint`
- [ ] `pnpm e2e` when the change touches sessions, delegation or agent adapters

## Checklist

- [ ] One topic with no unrelated fixes, renames or reformatting
- [ ] No files moved or directories reorganized without a clear reason
- [ ] A bug fix includes a regression test, or the reason is documented below
- [ ] No mock or canned-response path was added to product code
- [ ] New user-visible strings were added to the language packs
- [ ] New configuration keys were documented with `pnpm config:reference`
- [ ] No credentials, private endpoint parameters or private transcripts are present

## Anything reviewers should know

<!-- Trade-offs, follow-ups or parts you are unsure about. -->
