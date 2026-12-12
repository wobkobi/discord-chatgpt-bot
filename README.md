# Discord ChatGPT Bot

A lightweight Discord bot using Discord.js and OpenAI’s ChatGPT. Features thread-aware memory,
persona/fine-tuned modes, cooldowns, emoji replacement, LaTeX rendering, image-and-file inputs, and
rotating logs.

---

## 📂 Project Layout

```txt
src/
├─ commands/         Slash commands (ask, setCooldown, stop, …)
├─ controllers/      Event handlers (messages, interactions)
├─ services/         Core logic (prompt builder, LaTeX renderer, persona)
├─ store/            In-memory + encrypted persistence (user & clone memory)
├─ utils/            Helpers (cooldown, file I/O, logging, Discord formatting)
└─ index.ts          Entry point
```

---

## 🚀 Quickstart

1. **Clone & install**

   ```bash
   git clone https://github.com/wobkobi/discord-chatgpt-bot.git
   cd discord-chatgpt-bot
   npm install
   ```

2. **Configure**
   - Copy the environment example and fill in your values:
     - On macOS/Linux:

       ```bash
       cp .env.example .env
       ```

     - On Windows (PowerShell or CMD):

       ```powershell
       copy .env.example .env
       ```

   - Copy the persona template:
     - On macOS/Linux:

       ```bash
       cp src/config/persona.example.json src/config/persona.json
       ```

     - On Windows (PowerShell or CMD):

       ```powershell
       copy src\config\persona.example.json src\config\persona.json
       ```

   - Edit **`.env`** and **`src/config/persona.json`** in any text editor to set your credentials,
     keys, and persona text. `data/persona.json` also works and takes priority.

3. **Run**

   ```bash
   npm run dev
   ```

---

## ⚙️ Usage

- **/ask** – Ask the bot privately (ephemeral reply).
- **/setbot** – (Owner) Change the bot’s username and/or avatar image.
- **/setCooldown** – (Owner/Admin) Adjust rate limits per-guild.
- **/setinterjection** – (Owner/Admin) Configure random interjection frequency.
- **/stop** – (Owner) Gracefully shut down the bot.

Mention the bot (or wait for a random interjection) in any channel to see persona-driven replies,
math rendering (`\[ … \]` → attached images), image/file support, and more.

---

## 🛠️ Configuration

- **Bot mode**: `BOT_MODE` picks exactly one of three modes (case-insensitive; unset means `plain`,
  any other value stops the bot at startup):
  - `finetune` - replies come from `FINE_TUNED_MODEL_NAME`. The system prompt opens with the line
    the model was trained on, "You are a chatbot that replies in the style of {name}.", filled from
    `FINE_TUNE_NAME` (set it to the display name used in training; the bot's own name is used with a
    warning otherwise), followed by short input and formatting notes only. Images are dropped unless
    `FINE_TUNED_SUPPORTS_VISION=true`. If the fine-tuned model no longer exists, the reply falls
    back to `OPENAI_MODEL` in `persona` mode when the persona file has a `baseDescription`,
    otherwise in `plain` mode.
  - `persona` - `OPENAI_MODEL` (default `gpt-6-luna`) with the persona file's `baseDescription` (and
    `caricature`, if set). On every reply it also gets about 16 real exchanges by the cloned person
    from the example bank, mostly the ones closest to the current conversation, plus their recent
    messages as style samples. The example bank is required: without it the bot stops at startup.
    See [Building a persona](#-building-a-persona).
  - `plain` - `OPENAI_MODEL` with neither.
- **Locale**: `BOT_LOCALE` (a tag such as `en-NZ`) tells the model to write that region's spelling
  and to use its currency and time zone, in persona and plain modes. It names the region instead of
  listing local slang, since a word list makes the model drop those words into every reply; in
  persona mode slang still comes only from the examples. The persona builder spells its drafted
  description for the same locale. Unset leaves the model's default, usually American spelling.
- **Memory**: Each exchange is saved per user (encrypted, capped at 4,000 characters) and shown to
  the model as dated notes, kept separate per server, DM and `/ask`. Threads reset after 10
  messages.
- **Emotes and stickers**: In a server, the bot is told the names of that server's custom emotes and
  stickers and can use them. It sends at most one sticker per reply, only from the current server;
  stickers from other servers and Discord's default stickers are never used. Stickers people send
  reach the model as their name plus the image.
- **Logging**: Daily-rotating logs in `logs/`, level set by `LOG_LEVEL`.
- **Persona file**: Loaded from `PERSONA_FILE` if set, then `data/persona.json`, then
  `src/config/persona.json`. Keys:
  - `cloneUserId` (quoted) and `baseDescription`.
  - `name` (optional): the cloned person's display name, used in the examples and style samples.
  - `examplesFile` (optional): the example bank, relative to the persona file. Defaults to
    `persona-examples.json` beside it.
  - `caricature` (optional): free text saying what to exaggerate. The bot keeps the person's real
    voice from the examples and turns these traits up well past life-size. Leave it out for a
    faithful clone.
  - `styleRules` (optional): switches applied to every reply outside code: `lowercase`,
    `stripTrailingPeriod` (one full stop at the end of a line; `...` stays) and `stripDashes` (em
    and en dashes become commas).

  Markdown emphasis, escaped quotes and em dashes in the description and caricature are cleaned at
  load with a warning. The Discord formatting guide is built in; set `USE_MARKDOWN_GUIDE=false` to
  leave it out of the prompt.

---

## 🎭 Building a persona

A persona is built from a person's real Discord messages.

1. Export the channels they talk in with
   [DiscordChatExporter](https://github.com/Tyrrrz/DiscordChatExporter):
   - Use the format **JSON** and log in with a bot token, not your own account.
   - Export whole channels, not only their messages, so the builder can see what they replied to.
   - Set **After** to 6-12 months back, and turn **Download assets** off.
2. Build the example bank and a draft persona. `--user` takes a user ID or a name. `--notes` is
   optional and adds a drafted `caricature` built from your notes.

   ```powershell
   npx tsx scripts/build-persona.ts --export "fine tuning/exports/alice" --user alice --out "fine tuning/built/alice" --describe --notes "always bragging about her cat"
   ```

   This writes `persona-examples.json` and `persona.draft.json`, and prints five sample exchanges so
   you can check the grouping. The description quotes only phrases the person used on at least 3
   different days and far more than the rest of the group; one-off jokes stay in the example bank.
   Any quote in the draft they said fewer than 3 times is printed and listed in its `comment`. It
   needs `OPENAI_API_KEY` in `.env`. Embedding a few thousand exchanges costs a few cents.

3. Review and edit `persona.draft.json`, then save it as `persona.json`. Copy both files into the
   bot's `data/` folder and set `BOT_MODE=persona`.

The bot keeps learning while it runs. Every server message the person sends where the bot can see it
becomes a candidate style sample for that server. The bank remembers the last message it read in
each channel; when the bot starts, and again 10 minutes after the person goes quiet (at most an hour
after they start), it reads everything posted since (up to 10,000 messages per channel per run),
adds their new replies to the bank, and saves its place, so the bank stays current without a fresh
export. A channel they talk in that the export didn't cover is followed from then on, if it is in a
server the bank already follows. That needs the bot to have Read Message History in those channels;
a channel it can't read is skipped. Embedding the new replies costs a fraction of a cent.

The bot labels people by Discord username and also tells the model their server nicknames. Discord
has no field for real names, so the bot keeps `data/people.json`, keyed by user ID (IDs survive
renames). It adds people as they post or get mentioned and keeps their `username` and `nickname`
current; fill in `names` with what friends call them, real names included. The bot never changes
`names`, rereads the file when it changes, and can ping someone by any of them:

```json
{ "123456789012345678": { "username": "sam_99", "nickname": "Sammy", "names": ["Sam"] } }
```

Without the privileged Server Members intent the bot can't list everyone at startup, so someone who
hasn't posted or been mentioned since the bot started isn't in the file yet.

---

## 🐳 Docker / TrueNAS

Every push to `main` builds an image and publishes it to `ghcr.io/wobkobi/discord-chatgpt-bot`,
tagged `latest`, the `package.json` version and the commit SHA. The `Build:` line in the boot log
names the commit the running image came from.

```powershell
docker run --env-file .env -v ${PWD}/data:/app/data -v ${PWD}/logs:/app/logs ghcr.io/wobkobi/discord-chatgpt-bot:latest
```

- `/app/data` holds memory, conversations, guild config and `persona.json`; `/app/logs` holds the
  rotated logs. Mount both, or a restart loses them.
- Secrets come from the env file only and are never baked into the image.
- One image runs any number of bots: give each its own `.env`, `data/` and `logs/`.

For TrueNAS, [deploy/truenas.yaml](deploy/truenas.yaml) is a compose file for Apps > Install via
YAML, with the folder setup steps in its header. Restarting the app pulls the newest `latest`.

---

## 📄 Licence

[MIT Licence](LICENSE)
