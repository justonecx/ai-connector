# JustOneCX AI connector

A small Cloudflare Worker that runs in **your own** Cloudflare account. When the JustOneCX AI agent needs to search your help content or write a reply, it sends a signed request to this Worker, and the Worker calls the AI for you.

**Your AI keys never reach JustOneCX.** They stay in your Cloudflare account. JustOneCX stores only this Worker's address, the provider name and the model name.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/justonecx/ai-connector)

## Set it up with one command

In JustOneCX open **Chat, AI agent** and copy the command. It has your connection code in it (your workspace id, not a password):

```
npx -y github:justonecx/ai-connector <connection code>
```

It opens Cloudflare in your browser, where you sign in or create a free account and press **Allow**. Then it puts this Worker in your account and opens JustOneCX with the address filled in. Press **Connect**.

It needs Git and Node.js 22.19 or newer, but no GitHub account. [`setup.mjs`](setup.mjs) only calls Cloudflare's own tool, `wrangler`: it never sees a password, token or key, and sends nothing to JustOneCX. Run it again to update the same Worker.

| Option | Meaning |
|---|---|
| `--openrouter` | Also asks for an [OpenRouter](https://openrouter.ai) key and passes it to Cloudflare. Make a **separate key with a small spending limit**. |
| `--account <id>` | The Cloudflare account to use, when you have more than one. |
| `--name <name>` | Another name for the Worker. |
| `--no-open` | Does not open JustOneCX at the end. |

## Set it up in the browser

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up) and a free GitHub or GitLab account (Cloudflare copies this code there and deploys from it).

1. In JustOneCX open **Chat, AI agent**, then the **In the browser** tab, and copy the **connection code**.
2. Press **Deploy to Cloudflare** above. Sign in, connect GitHub or GitLab, paste the connection code. For OpenRouter paste your key; otherwise leave the word `none` in that field.
3. **Leave "Protect with Cloudflare Access" off.** With it on, JustOneCX cannot reach the Worker.
4. When the deploy finishes, copy the Worker's address (it ends in `.workers.dev`), paste it into JustOneCX and press **Connect**.

"Create private Git repository" is off by default. That is harmless, because no key is ever written to the repository.

## What it does

| Route | What it does |
|---|---|
| `GET /health` | Version, which providers are set up, the search model, the backup. No secrets. |
| `POST /v1/embed` | Turns text into search vectors with Workers AI (`@cf/baai/bge-m3`). Signed requests only. |
| `POST /v1/chat` | Writes a reply with the chosen provider. Signed requests only. |

Everything else is `404`. There is no CORS, so web pages cannot call it. It contains no prompts and no product logic, and it never logs message text or keys.

Search always runs on Cloudflare Workers AI, whichever provider writes the replies.

## Settings (all optional)

Add these in the Cloudflare dashboard under your Worker, **Settings, Variables and Secrets**.

| Name | Meaning |
|---|---|
| `OPENROUTER_API_KEY` | Your OpenRouter key (add it as a **Secret**). |
| `OPENROUTER_DATA_COLLECTION` | `deny` (default) only uses model providers that say they do not keep or learn from your chats. `allow` lifts that. **Warning:** with `allow`, your visitors' messages may be stored or used for training by the model provider. Some free models only work with `allow`. |
| `BACKUP_PROVIDER` | `cloudflare` or `openrouter`. Used only when the chosen provider fails. |
| `BACKUP_MODEL` | The backup's model, for example `@cf/google/gemma-4-26b-a4b-it`. Needed with `BACKUP_PROVIDER`. |
| `DAILY_REQUEST_LIMIT` | Most requests per day (UTC). Default 5000. Reading your website uses one or more per page. |

Order when something fails: your chosen provider, then your backup, then a person on your team. The connector never moves from a free OpenRouter model to a paid OpenRouter model. If you set a backup that can cost money, you have chosen that.

## Security

- Every `POST` must carry an Ed25519 signature made with JustOneCX's private key. It covers the method, path, workspace id, key id, time, a one-time number (nonce) and a hash of the exact body.
- The workspace id must equal your connection code, so another JustOneCX workspace cannot use your Worker.
- A request is accepted only within 60 seconds of its time.
- **Replay protection:** each nonce is remembered in a Durable Object (one small store for your Worker) for as long as its request could still be accepted, so the same request is refused a second time, from any location. This lasts as long as that store works; it is not a backup of anything.
- The daily limit counts only requests with a valid signature, so strangers cannot use it up.
- Whoever holds JustOneCX's private signing key could send requests your Worker accepts, and so spend your AI allowance. They could not read your keys. Delete the Worker to stop it at once.

The only JustOneCX value in this repository is the public signing key in [`src/keys.ts`](src/keys.ts). It holds two entries while a key is being replaced.

## Updating

Your copy does not update itself. JustOneCX tells you when a newer version is needed; run the setup command again with `--name` and your Worker's name. If you used the button, copy the new files into your repository.

## Removing it

Press **Disconnect** in JustOneCX, then delete the Worker in the Cloudflare dashboard (Workers & Pages) and the copied repository.

## Adding a provider

One file in `src/providers/` with `chat` and `mapError` (and `configured`), and one line in `src/providers/index.ts`. Error kinds: `auth`, `allowance`, `credits`, `busy`, `retired`, `timeout`, `other`.

## Run it locally

```
npm install
cp .dev.vars.example .dev.vars   # put a workspace id in CONNECTION_CODE
npm run dev
```

The `AI` binding calls your real Cloudflare account even locally.

## Licence

MIT, see [LICENSE](LICENSE).
