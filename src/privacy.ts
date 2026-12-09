/**
 * Wallet lists and staking replies must not appear in groups/channels where
 * other members can read them. Public chain lookups are still public data;
 * the risk is leaking *which* wallets a user tracks.
 */

export const PRIVATE_CHAT_REQUIRED = [
  "For your privacy, wallet tracking and staking commands only work in a private chat with this bot.",
  "",
  "Open a DM with me (tap my name → Message), then run the command again.",
  "Your tracked wallets stay keyed to your Telegram user and are not shared with other users.",
].join("\n");

/** True when Telegram chat type is a 1:1 DM. */
export function isPrivateTelegramChat(chatType: string | undefined | null): boolean {
  return chatType === "private";
}
