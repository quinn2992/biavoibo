# Biavoibo

A push-to-talk live translator for two people who don't share a language.
English ↔ Vietnamese today.

Each person opens it on their own phone. You hold your button and speak
English, and Vietnamese plays out of the other phone. They hold theirs and
speak Vietnamese, and English plays out of yours. Both screens show the
transcript in both languages, so when a translation comes out wrong you can
see it and laugh instead of nodding along confused.

I built it to talk with my Vietnamese father-in-law without my wife
translating every sentence. The name comes from *uống bia với bố*: drinking
beer with dad. [The story, with a video](https://x.com/Quinn2992/status/2137715232814387321).

**Don't want to set anything up?** Use the hosted version at
[biavoibo.com](https://biavoibo.com/?ref=github). It has 60 free minutes and
needs no keys. This repo is the same code, for people who would rather run
their own copy with their own keys.

## What it does

- **Two phones, any distance.** The second person scans a QR code or types a
  4-character code. Nothing to install. It also works during a video call.
- **One phone on the table.** Two hold-to-talk buttons, one per language.
- **Push-to-talk decides the turn.** It never cuts you off when you pause to
  think, and it never translates the room.
- **The right family words.** Vietnamese changes "I" and "you" depending on
  who is talking to whom. You tell it who is across the table (dad, mom, an
  older man, a friend) and it uses con/bố, cô/chú, anh/em instead of calling
  everyone "bạn".
- **Southern or Northern Vietnamese.**

## Which models it uses

| Step | Model | Notes |
|---|---|---|
| Listening (speech to text) | `gpt-4o-transcribe` | The speaker's language is pinned, because auto-detect invents other languages on noisy phone audio. |
| Translating and speaking | `gpt-realtime-2.1` | Runs in text mode: it translates the transcript, then speaks it. Falls back to `gpt-realtime-2`, then `gpt-realtime`. |
| Two-phone connection | [Daily](https://www.daily.co) | Carries the audio between the phones. Not an AI model. |

Things I tried that were worse: letting the realtime model interpret the
audio directly (it sometimes answered the question instead of translating
it), and OpenAI's purpose-built `gpt-realtime-translate` (cheaper, but it
invented sentences in English → Vietnamese). Both are still in the code
behind URL switches, documented at the top of `src/config.js`.

## Run your own copy

You need an [OpenAI API key](https://platform.openai.com/api-keys) and, for
two-phone mode, a free [Daily API key](https://dashboard.daily.co).

**Fastest: deploy to Vercel**

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fquinn2992%2Fbiavoibo&env=OPENAI_API_KEY,DAILY_API_KEY&envDescription=Your%20OpenAI%20key%2C%20and%20a%20free%20Daily%20key%20for%20two-phone%20mode&project-name=biavoibo&repository-name=biavoibo)

Paste the two keys when asked, wait for the deploy, and open the URL on your
phone. Phones need HTTPS for the microphone, and Vercel gives you that.

**On your computer**

```sh
git clone https://github.com/quinn2992/biavoibo
cd biavoibo
npm install
cp .env.example .env.local    # then put your keys in it
npx vercel dev
```

### Keep your URL private

With only the two keys set, there is no login: **anyone who has your URL can
talk on your OpenAI bill.** That is fine for you and your family. Don't post
the URL. If you want to share your copy more widely, add a Postgres database
(`DATABASE_URL`, for example a free [Neon](https://neon.tech) one). That
turns on credit codes: people need a code to start, and you mint codes in
`admin.html`. Selling minutes through Stripe is optional on top of that. See
`.env.example`.

`privacy.html` describes the hosted service at biavoibo.com. Rewrite it for
your own copy if other people will use it.

## How the code is laid out

Vanilla JS modules. No framework, no build step, no client dependencies.

| Path | What |
|---|---|
| `index.html`, `app.js` | the page and its entry module |
| `src/config.js` | URL switches (documented at the top), per-direction engine config, interpreter instructions |
| `src/oai.js` | one OpenAI realtime session per speaking direction |
| `src/session.js` | WebRTC setup with OpenAI |
| `src/daily.js` | two-phone mode over a private Daily room |
| `src/ptt.js` | push-to-talk handling |
| `src/audio.js` | microphone and playback |
| `src/audience.js` | "Talking with": pronouns, register and dialect |
| `src/credits.js`, `api/credits.js`, `api/_lib/` | credit codes, trials and payments (off unless a database is set) |
| `api/session.js` | mints short-lived OpenAI client secrets, so your key never reaches the browser |
| `api/room.js` | creates private Daily rooms |
| `test/` | `npm test`, no keys needed |

## Contributing

Pull requests are welcome, and I review and merge them myself. The most
useful ones right now are other language pairs, a man's voice option, and
lower delay. See [CONTRIBUTING.md](CONTRIBUTING.md).

If you try it with your own family, tell me what broke: open an issue, or
find me on X at [@Quinn2992](https://x.com/Quinn2992).

## License

MIT. `vendor/` holds the Daily JS SDK under its own license.
