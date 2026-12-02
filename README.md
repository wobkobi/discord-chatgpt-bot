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
  - `persona` - `OPENAI_MODEL` (default `gpt-6-luna`) with the persona file's `baseDescription` and,
    on every reply, recent messages from `cloneUserId` as style samples.
  - `plain` - `OPENAI_MODEL` with neither.
- **Memory**: Each exchange is saved per user (encrypted, capped at 4,000 characters) and shown to
  the model as dated notes, kept separate per server, DM and `/ask`. Threads reset after 10
  messages.
- **Emotes and stickers**: In a server, the bot is told the names of that server's custom emotes and
  stickers and can use them. It sends at most one sticker per reply, only from the current server;
  stickers from other servers and Discord's default stickers are never used. Stickers people send
  reach the model as their name plus the image.
- **Logging**: Daily-rotating logs in `logs/`, level set by `LOG_LEVEL`.
- **Persona file**: Loaded from `PERSONA_FILE` if set, then `data/persona.json`, then
  `src/config/persona.json`. Keys: `cloneUserId` (quoted), `baseDescription`, and an optional `name`
  (the cloned user's display name for style samples). Markdown emphasis, escaped quotes and em
  dashes in the description are cleaned at load with a warning. The Discord formatting guide is
  built in; set `USE_MARKDOWN_GUIDE=false` to leave it out of the prompt.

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
