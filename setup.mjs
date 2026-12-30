#!/usr/bin/env node
// One command that puts the connector in your own Cloudflare account:
//
//   npx -y github:justonecx/ai-connector <connection code>
//
// It uses Cloudflare's own tool (wrangler) and its browser sign-in. This script never sees a password, token or key,
// and sends nothing to JustOneCX. At the end it opens your JustOneCX workspace with the new address filled in.
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WRANGLER = "wrangler@4";
const APP_URL = "https://app.justonecx.com";
const HELP = `Usage: npx -y github:justonecx/ai-connector <connection code> [options]

The connection code is in JustOneCX under Chat, AI agent.

  --openrouter       also ask for an OpenRouter key (it goes straight to Cloudflare)
  --custom           also ask for the address and key of another OpenAI-compatible provider
  --account <id>     the Cloudflare account to use, when you have more than one
  --name <name>      another name for the Worker
  --no-open          do not open JustOneCX in the browser at the end`;

const say = (text) => console.log(`\n${text}`);
class Stop extends Error {}

function readArguments(argv) {
  const options = { open: true };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") options.help = true;
    else if (arg === "--openrouter") options.openrouter = true;
    else if (arg === "--custom") options.custom = true;
    else if (arg === "--no-open") options.open = false;
    else if (arg === "--account" || arg === "--name") options[arg.slice(2)] = argv[(index += 1)] ?? "";
    else if (arg.startsWith("-") || options.code) throw new Stop(`Unknown option: ${arg}\n\n${HELP}`);
    else options.code = arg.trim().toLowerCase();
  }
  if (options.help) return options;
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(options.code ?? "")) throw new Stop(`Add your connection code.\n\n${HELP}`);
  if (options.name !== undefined && !/^[a-z0-9][a-z0-9-]{0,53}$/.test(options.name)) throw new Stop("A Worker name has only small letters, numbers and dashes.");
  if (options.account !== undefined && !/^[0-9a-f]{32}$/.test(options.account)) throw new Stop("An account id has 32 letters and numbers.");
  // One Worker per workspace: running this again updates the same one, and never another workspace's.
  options.name ??= `justonecx-ai-${options.code.slice(0, 8)}`;
  return options;
}

/** Runs wrangler in `cwd`. `capture` returns what it prints instead of showing it. */
function wrangler(args, { cwd, env, capture = false }) {
  return new Promise((resolve, reject) => {
    const windows = process.platform === "win32";
    const child = spawn(windows ? "npx.cmd" : "npx", ["-y", WRANGLER, ...args], {
      cwd,
      env: { ...process.env, WRANGLER_HIDE_BANNER: "true", ...env },
      stdio: capture ? ["ignore", "pipe", "ignore"] : "inherit",
      // Windows can only start npx.cmd through a shell. Every argument is checked above or fixed here.
      shell: windows,
    });
    let output = "";
    child.stdout?.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ ok: code === 0, output }));
  });
}

async function whoami(cwd) {
  const { output } = await wrangler(["whoami", "--json"], { cwd, capture: true });
  try {
    return JSON.parse(output.slice(output.indexOf("{")));
  } catch {
    return { loggedIn: false };
  }
}

function chooseAccount(accounts, wanted) {
  if (wanted) return wanted;
  if (process.env.CLOUDFLARE_ACCOUNT_ID) return process.env.CLOUDFLARE_ACCOUNT_ID;
  if (accounts.length === 1) return accounts[0].id;
  if (accounts.length === 0) throw new Stop("This sign-in has no Cloudflare account. Create one at https://dash.cloudflare.com/sign-up and run this again.");
  const list = accounts.map((account) => `  --account ${account.id}   ${account.name}`).join("\n");
  throw new Stop(`You have more than one Cloudflare account. Run the same command again with one of these at the end:\n\n${list}`);
}

function deployedAddress(file) {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const targets = lines.filter((line) => line.type === "deploy").flatMap((line) => line.targets ?? []);
  const address = targets.find((target) => /^(https:\/\/)?[a-z0-9.-]+\.workers\.dev\/?$/.test(target));
  if (!address) throw new Stop("Cloudflare gave no workers.dev address. Open Workers & Pages once in the Cloudflare dashboard, then run this again.");
  return new URL(address.startsWith("https://") ? address : `https://${address}`).origin;
}

/** A new address needs a moment before it answers everywhere. */
async function waitUntilReady(address, providers) {
  for (let attempt = 0; attempt < 45; attempt += 1) {
    try {
      const response = await fetch(`${address}/health`, { redirect: "error", signal: AbortSignal.timeout(5_000) });
      const health = await response.json();
      if (health.ready && providers.every((id) => health.providers?.[id]?.configured)) return true;
    } catch {
      // Not there yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  return false;
}

function openInBrowser(url) {
  const [command, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => {});
  child.unref();
}

async function main() {
  const options = readArguments(process.argv.slice(2));
  if (options.help) return console.log(HELP);
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 19)) throw new Stop(`This needs Node.js 22.19 or newer. You have ${process.versions.node}. Get it at https://nodejs.org`);
  if ((options.openrouter || options.custom) && !process.stdin.isTTY) {
    throw new Stop(`${options.openrouter ? "--openrouter" : "--custom"} asks for your key, so run it yourself in a terminal. Never give the key to an assistant.`);
  }

  const folder = mkdtempSync(join(tmpdir(), "justonecx-ai-"));
  try {
    const source = dirname(fileURLToPath(import.meta.url));
    for (const item of ["src", "wrangler.jsonc", "tsconfig.json"]) cpSync(join(source, item), join(folder, item), { recursive: true });

    say("1/4  Checking your Cloudflare sign-in");
    let user = await whoami(folder);
    if (!user.loggedIn) {
      console.log("     Your browser opens Cloudflare. Sign in or create a free account, then press Allow.");
      await wrangler(["login"], { cwd: folder });
      user = await whoami(folder);
      if (!user.loggedIn) throw new Stop("Not signed in to Cloudflare. Run this again when you are ready.");
    }
    const env = { CLOUDFLARE_ACCOUNT_ID: chooseAccount(user.accounts ?? [], options.account) };

    say(`2/4  Putting the connector in your account as "${options.name}"`);
    const secrets = join(folder, "connection.json");
    const result = join(folder, "result.ndjson");
    writeFileSync(secrets, JSON.stringify({ CONNECTION_CODE: options.code }));
    const deployed = await wrangler(["deploy", "--name", options.name, "--secrets-file", secrets], { cwd: folder, env: { ...env, WRANGLER_OUTPUT_FILE_PATH: result } });
    if (!deployed.ok) {
      throw new Stop("Cloudflare did not accept the deploy; its message is above.\nIf it mentions a workers.dev subdomain: open https://dash.cloudflare.com/?to=/:account/workers-and-pages once, then run this again.");
    }
    const address = deployedAddress(result);

    if (options.openrouter) {
      say("     Paste your OpenRouter key. It goes straight to Cloudflare.");
      const saved = await wrangler(["secret", "put", "OPENROUTER_API_KEY", "--name", options.name], { cwd: folder, env });
      if (!saved.ok) throw new Stop("The OpenRouter key was not saved. Run this again.");
    }

    if (options.custom) {
      for (const [secret, ask] of [
        ["CUSTOM_AI_BASE_URL", "Paste your provider's https address, up to and including /v1. It goes straight to Cloudflare."],
        ["CUSTOM_AI_API_KEY", "Paste your provider's key. It goes straight to Cloudflare."],
      ]) {
        say(`     ${ask}`);
        const saved = await wrangler(["secret", "put", secret, "--name", options.name], { cwd: folder, env });
        if (!saved.ok) throw new Stop(`${secret} was not saved. Run this again.`);
      }
    }

    say("3/4  Waiting until it answers");
    const ready = await waitUntilReady(address, [...(options.openrouter ? ["openrouter"] : []), ...(options.custom ? ["custom"] : [])]);
    if (!ready && options.custom) console.log("     Your provider is not set up yet: the address must start with https://.");
    if (!ready) console.log("     It does not answer yet. A new Cloudflare address can need a few minutes; the next step still works then.");

    const query = new URLSearchParams({ tab: "ai-agent", connector: address, ...(options.custom ? { provider: "custom" } : options.openrouter ? { provider: "openrouter" } : {}) });
    const link = `${APP_URL}/workspaces/${options.code}/chat?${query}`;
    say(`4/4  Your connector: ${address}\n     Now press Connect in JustOneCX:\n     ${link}\n`);
    if (options.open) openInBrowser(link);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`\n${error instanceof Stop ? error.message : `Something went wrong: ${error.message}`}\n`);
  process.exitCode = 1;
});
