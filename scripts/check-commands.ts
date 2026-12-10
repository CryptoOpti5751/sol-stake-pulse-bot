import assert from "node:assert/strict";
import { BOT_COMMANDS, HELP, STAKE_OPTION_USAGE } from "../src/bot.js";

const required = [
  "start",
  "price",
  "currency",
  "addwallet",
  "removewallet",
  "wallets",
  "stakes",
  "rewards",
  "notify",
  "help",
  "cancel",
] as const;

const byName = new Map(BOT_COMMANDS.map((entry) => [entry.command, entry.description]));

for (const name of required) {
  assert.ok(byName.has(name), `missing BotCommand: /${name}`);
  const description = byName.get(name)!;
  assert.ok(description.length > 0, `empty description for /${name}`);
  assert.ok(
    description.length <= 256,
    `description for /${name} exceeds Telegram's 256-char limit (${description.length})`,
  );
}

assert.equal(BOT_COMMANDS.length, required.length, "unexpected extra BotCommands");

assert.match(HELP, /\/help — list available commands/);
assert.match(HELP, /\/cancel — cancel an in-progress rewards filter prompt/);
assert.match(HELP, /\/stakes help/);

assert.match(STAKE_OPTION_USAGE, /\/stakes help/);
assert.match(STAKE_OPTION_USAGE, /state:active\|activating\|deactivating\|inactive/);
assert.match(STAKE_OPTION_USAGE, /Vortex display name/);
assert.match(STAKE_OPTION_USAGE, /validator:Jito/);
assert.match(STAKE_OPTION_USAGE, /vote address/);

const stakes = byName.get("stakes")!;
assert.match(stakes, /stakes help/i);

console.log("command menu + /stakes help checks passed");
