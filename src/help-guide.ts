/**
 * Progressive new-user guide + sectioned HTML help for Telegram.
 * Send with parse_mode: "HTML".
 */

function cmd(name: string): string {
  return `<code>/${name}</code>`;
}

function line(command: string, description: string): string {
  return `${cmd(command)} — ${description}`;
}

export type HelpTopicId =
  | "start"
  | "price"
  | "wallets"
  | "stakes"
  | "rewards"
  | "alerts"
  | "all";

const TOPIC_ORDER: Array<{ id: HelpTopicId; label: string }> = [
  { id: "start", label: "Getting started" },
  { id: "wallets", label: "Wallets" },
  { id: "stakes", label: "Stakes & insights" },
  { id: "rewards", label: "Rewards" },
  { id: "alerts", label: "Alerts" },
  { id: "price", label: "Price & fiat" },
  { id: "all", label: "All commands" },
];

/** Compact first-run guide (also used by /guide). */
export function formatGettingStartedHtml(privacyLine: string): string {
  return [
    "<b>Welcome to SolStakePulseBot</b>",
    "Track Solana native staking for your wallets — in a private DM.",
    "",
    privacyLine,
    "",
    "<b>Get started in 4 steps</b>",
    `1. Open a <b>private chat</b> with this bot`,
    `2. <code>/addwallet &lt;solana_address&gt;</code>`,
    `3. ${cmd("stakes")} · ${cmd("rewards")} · ${cmd("summary")}`,
    `4. <code>/notify on</code>`,
    "",
    `Tip: tap a topic below, or run ${cmd("help")} anytime.`,
  ].join("\n");
}

/** Top-level /help menu copy. */
export function formatHelpMenuHtml(): string {
  return [
    "<b>SolStakePulseBot help</b>",
    "Pick a topic for a short guide, or open the full command list.",
    "",
    `New here? Start with <b>Getting started</b>, or run ${cmd("guide")}.`,
    "",
    "<i>Wallet and staking commands only work in a private DM.</i>",
  ].join("\n");
}

export function formatHelpTopicHtml(topic: HelpTopicId): string {
  switch (topic) {
    case "start":
      return [
        "<b>Getting started</b>",
        "Use a private DM so addresses stay between you and the bot.",
        "",
        line("addwallet &lt;address&gt;", "start tracking a wallet"),
        line("stakes", "see stake accounts (filters + CSV buttons)"),
        line("rewards", "lifetime inflation rewards statement"),
        line("notify on", "epoch rewards + activate/deactivate alerts"),
        line("summary", "one-screen snapshot of wallets and stake"),
        "",
        `Deep dive: ${cmd("stakes help")} · ${cmd("notify")} status`,
      ].join("\n");
    case "price":
      return [
        "<b>Price &amp; fiat</b>",
        line("price", "live SOL price in your preferred fiat"),
        line("currency", "show preferred fiat (default USD)"),
        line("currency list", "CoinGecko-supported codes"),
        line("currency &lt;code&gt;", "set fiat, e.g. /currency eur"),
        line("epoch", "current Solana epoch + ETA to next"),
      ].join("\n");
    case "wallets":
      return [
        "<b>Wallets</b>",
        "Tracked per Telegram user. Private DM only.",
        "",
        line("addwallet &lt;address&gt;", "validate and store a pubkey"),
        line("removewallet &lt;address&gt;", "stop tracking"),
        line("wallets", "list your tracked wallets"),
        line("summary", "wallets + total stake + notify/fiat"),
        line("forget confirm", "wipe your wallets, prefs, and notify data"),
      ].join("\n");
    case "stakes":
      return [
        "<b>Stakes &amp; insights</b>",
        line("stakes", "discover stake accounts (names via Vortex)"),
        line("stakes help", "full options guide"),
        line("validators", "who you stake to + SOL totals"),
        line("summary", "totals + notify/fiat snapshot"),
        line("epoch", "epoch progress + ETA"),
        "",
        "<b>Useful options</b>",
        `<code>/stakes state:active sort:highest</code>`,
        `<code>/stakes validator:Jito sort:validator</code>`,
        "",
        "Inline buttons on /stakes: state filters, name sort, Export CSV.",
      ].join("\n");
    case "rewards":
      return [
        "<b>Rewards</b>",
        line("rewards", "lifetime inflation rewards (incl. closed stakes)"),
        line("rewards &lt;address&gt;", "one wallet only"),
        "",
        "On the report: <b>Filters</b>, <b>Expand epoch</b>, <b>Show older/newer</b>, <b>Export CSV</b>.",
        `Cancel an open filter prompt with ${cmd("cancel")}.`,
      ].join("\n");
    case "alerts":
      return [
        "<b>Alerts</b>",
        line("notify on|off|status", "enable or check notifications"),
        line("notify quiet &lt;start&gt; &lt;end&gt;", "UTC quiet hours (suppress sends)"),
        line("notify quiet off", "disable quiet hours"),
        line(
          "notify alerts &lt;type&gt; &lt;on|off&gt;",
          "reward · activated · deactivated · withdrawable · withdrawn",
        ),
        "",
        "Quiet hours still update internal state; Telegram messages are skipped.",
      ].join("\n");
    case "all":
      return formatAllCommandsHtml();
    default: {
      const _exhaustive: never = topic;
      return _exhaustive;
    }
  }
}

/** Full grouped command list (aesthetic replacement for the old flat HELP dump). */
export function formatAllCommandsHtml(): string {
  return [
    "<b>All commands</b>",
    "",
    "<b>Price &amp; fiat</b>",
    line("start", "welcome + getting started"),
    line("price", "current SOL price (your fiat)"),
    line("currency", "show preferred fiat"),
    line("currency list", "CoinGecko-supported vs currencies"),
    line("currency &lt;code&gt;", "set preferred fiat (default usd)"),
    line("epoch", "current Solana epoch + ETA to next"),
    "",
    "<b>Wallets</b>",
    line("addwallet &lt;solana_address&gt;", "track a wallet for your Telegram user"),
    line("removewallet &lt;solana_address&gt;", "stop tracking a wallet"),
    line("wallets", "list wallets you are tracking"),
    line("forget confirm", "wipe your wallets, fiat prefs, notify state, and sessions"),
    "",
    "<b>Staking insights</b>",
    line("summary", "wallets, total stake, notify/fiat, last reward epoch"),
    line("validators", "validators you are staked to (name + SOL)"),
    line(
      "stakes [solana_address] [options]",
      "stake accounts; inline filters + Export CSV — /stakes help",
    ),
    "",
    "<b>Rewards</b>",
    line(
      "rewards [solana_address]",
      "lifetime inflation rewards; Filters, Expand epoch, Show older/newer, Export CSV",
    ),
    "",
    "<b>Alerts</b>",
    line("notify [on|off|status]", "enable, disable, or check staking notifications"),
    line("notify quiet &lt;start&gt; &lt;end&gt;|off", "UTC quiet hours (suppress Telegram alerts)"),
    line(
      "notify alerts …",
      "show or toggle reward/activate/deactivate/withdrawable/withdrawn",
    ),
    "",
    "<b>Help</b>",
    line("help", "topic guide + command list"),
    line("guide", "getting-started walkthrough"),
    line("cancel", "cancel an in-progress rewards filter prompt"),
    "",
    "<i>Privacy: use a private DM for wallet/staking commands. Tracked wallets are stored per Telegram user and are not shown to other users.</i>",
  ].join("\n");
}

/** @deprecated Prefer formatAllCommandsHtml / topic helpers; kept for tests & callers. */
export const HELP = formatAllCommandsHtml();

export function helpMenuKeyboard(): {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
} {
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < TOPIC_ORDER.length; i += 2) {
    const left = TOPIC_ORDER[i]!;
    const right = TOPIC_ORDER[i + 1];
    const row = [{ text: left.label, callback_data: `hg:${left.id}` }];
    if (right) {
      row.push({ text: right.label, callback_data: `hg:${right.id}` });
    }
    rows.push(row);
  }
  return { inline_keyboard: rows };
}

export function gettingStartedKeyboard(): {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
} {
  return {
    inline_keyboard: [
      [
        { text: "Getting started", callback_data: "hg:start" },
        { text: "Full command list", callback_data: "hg:all" },
      ],
      [
        { text: "Wallets", callback_data: "hg:wallets" },
        { text: "Stakes & insights", callback_data: "hg:stakes" },
      ],
      [
        { text: "Rewards", callback_data: "hg:rewards" },
        { text: "Alerts", callback_data: "hg:alerts" },
      ],
      [{ text: "Help menu", callback_data: "hg:menu" }],
    ],
  };
}

export function helpTopicKeyboard(topic: HelpTopicId): {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
} {
  const others = TOPIC_ORDER.filter((entry) => entry.id !== topic).slice(0, 4);
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < others.length; i += 2) {
    const left = others[i]!;
    const right = others[i + 1];
    const row = [{ text: left.label, callback_data: `hg:${left.id}` }];
    if (right) {
      row.push({ text: right.label, callback_data: `hg:${right.id}` });
    }
    rows.push(row);
  }
  rows.push([{ text: "Help menu", callback_data: "hg:menu" }]);
  return { inline_keyboard: rows };
}

export function parseHelpTopicId(raw: string): HelpTopicId | "menu" | null {
  const id = raw.trim().toLowerCase();
  if (id === "menu") {
    return "menu";
  }
  if (
    id === "start" ||
    id === "price" ||
    id === "wallets" ||
    id === "stakes" ||
    id === "rewards" ||
    id === "alerts" ||
    id === "all"
  ) {
    return id;
  }
  return null;
}
