# Contributing

Thanks for helping. This started as a tool for one family, and I'd like it to
work for more of them.

## How it works

- Open a pull request against `main`. I (Quinn) review and merge.
- Keep each PR to one thing. A small PR gets merged fast.
- Run `npm test` before you push. It needs no keys.
- If you changed anything in the talking path (audio, turns, translation),
  say in the PR how you tested it: which phones, which browser, which
  languages, and how noisy the room was.

## Good first contributions

1. **Another language pair.** Today English ↔ Vietnamese is built in. The
   first step is making the pair a setting instead of code: see `LANGS` and
   `DIRECTIONS` in `src/config.js`, the interpreter instructions in
   `src/config.js` and `api/session.js`, and the `t(en, vi)` screen labels.
   If you speak the language natively, your test notes are worth as much as
   the code.
2. **A man's voice option.** My father-in-law's main feedback is that the app
   speaks for him in a woman's voice. The voice is set in `api/session.js`.
3. **Lower delay.** Each turn is transcribe → translate → speak. Ideas and
   measurements welcome (timings are in the debug log: tap the version number).
4. **Vietnamese dialects.** Southern and Northern have had the most testing.
   Central has had none.

## Bugs

Open an issue with your phone, browser, what you said, and what came out.
The debug log (tap the version number in the app) helps a lot.

## Style

Vanilla JS modules, no framework, no build step. Comments explain why a line
exists, usually with the date and what went wrong before it.
