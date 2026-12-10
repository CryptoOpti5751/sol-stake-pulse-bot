import assert from "node:assert/strict";
import { BOT_COMMANDS, HELP, STAKE_OPTION_USAGE } from "../src/bot.js";
import {
  formatGettingStartedHtml,
  formatHelpMenuHtml,
  formatHelpTopicHtml,
  helpMenuKeyboard,
  parseHelpTopicId,
} from "../src/help-guide.js";

const required = [
  "start",
  "guide",
  "help",
  "price",
  "currency",
  "addwallet",
  "removewallet",
  "wallets",
  "summary",
  "validators",
  "epoch",
  "stakes",
  "rewards",
  "notify",
  "forget",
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

assert.match(HELP, /\/help/);
assert.match(HELP, /topic guide \+ command list/);
assert.match(HELP, /\/cancel/);
assert.match(HELP, /\/forget confirm/);
assert.match(HELP, /\/summary/);
assert.match(byName.get("forget")!, /wipe/i);
assert.match(HELP, /\/validators/);
assert.match(HELP, /\/epoch/);
assert.match(HELP, /\/notify quiet/);
assert.match(HELP, /\/stakes help/);
assert.match(HELP, /<b>All commands<\/b>/);
assert.match(HELP, /<b>Staking insights<\/b>/);

assert.match(formatHelpMenuHtml(), /SolStakePulseBot help/);
assert.match(formatGettingStartedHtml("private ok"), /Get started in 4 steps/);
assert.match(formatHelpTopicHtml("stakes"), /Stakes/);
assert.match(formatHelpTopicHtml("alerts"), /Quiet hours/);
assert.equal(parseHelpTopicId("menu"), "menu");
assert.equal(parseHelpTopicId("wallets"), "wallets");
assert.equal(parseHelpTopicId("nope"), null);
assert.ok(helpMenuKeyboard().inline_keyboard.length >= 3);

assert.match(STAKE_OPTION_USAGE, /\/stakes help/);
assert.match(STAKE_OPTION_USAGE, /state:active\|activating\|deactivating\|inactive/);
assert.match(STAKE_OPTION_USAGE, /typo tolerance/);
assert.match(STAKE_OPTION_USAGE, /display name A→Z/);
assert.match(STAKE_OPTION_USAGE, /validator:Jito/);
assert.match(STAKE_OPTION_USAGE, /Export CSV/);

const stakes = byName.get("stakes")!;
assert.match(stakes, /stakes help/i);
assert.match(byName.get("guide")!, /getting-started/i);

console.log("command menu + help guide checks passed");
