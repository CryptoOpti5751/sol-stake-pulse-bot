import assert from "node:assert/strict";
import { isPrivateTelegramChat, PRIVATE_CHAT_REQUIRED } from "../src/privacy.js";

assert.equal(isPrivateTelegramChat("private"), true);
assert.equal(isPrivateTelegramChat("group"), false);
assert.equal(isPrivateTelegramChat("supergroup"), false);
assert.equal(isPrivateTelegramChat("channel"), false);
assert.equal(isPrivateTelegramChat(undefined), false);
assert.equal(isPrivateTelegramChat(null), false);
assert.match(PRIVATE_CHAT_REQUIRED, /private chat/i);
assert.match(PRIVATE_CHAT_REQUIRED, /Telegram user/i);

console.log("privacy checks passed");
