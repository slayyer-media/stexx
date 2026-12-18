/**
 * Builds the text pages of https://stexx.gay from docs/legal/*.md, so the site and the repo can't say different things.
 *
 *   bun site/build.ts           write site/{privacy,terms,guidelines,support}.html
 *   bun site/build.ts --check   fail if a committed page is out of date (CI)
 *
 * The drafts mark what only the owner can fill in with [brackets]. Each one needs an entry in `blanks` below that says
 * what visitors see meanwhile. The build fails on a bracket without an entry, and on an entry whose text is gone from
 * the draft, so an unfilled blank never goes public and a filled one can't be overwritten by its stand-in.
 *
 * At launch: fill in the drafts, delete their `blanks`, and drop `draftNotice`.
 */
import { join } from "node:path";

const site = import.meta.dir;
const legal = join(site, "..", "docs", "legal");

const SOON = "before the app launches";

interface Page {
  source?: string;
  markdown?: string;
  title: string;
  description: string;
  notice?: string;
  blanks?: [draft: string, shown: string][];
}

const draftNotice = (rest: string) =>
  `**Draft, not in force yet.** Stexx hasn't launched, a lawyer hasn't reviewed this page, and parts of it will change or be completed ${SOON}. ${rest}`;

const pages: Record<string, Page> = {
  privacy: {
    source: "privacy-policy.md",
    title: "Privacy Policy",
    description: "What the Stexx app will collect, why, who handles it and how long it is kept. Draft.",
    notice: draftNotice(
      "It describes the app. This website sets no cookies and loads no analytics; Cloudflare, which delivers it, sees your IP address.",
    ),
    blanks: [
      ["*Last updated: [date]*\n\n", ""],
      [
        "Stexx is run by [legal entity name, address]. For anything about your data, write to [privacy@stexx.gay]. [If required: our representative in the EU / UK is ….]",
        `The company that runs Stexx, its address and a privacy contact will be named here ${SOON}. Until then, see [Support](/support).`,
      ],
      [
        " [EU/UK: we process it on the basis of your explicit consent, which you give when you create a profile and can withdraw at any time by deleting your account.]",
        ` The legal basis for this in the EU and UK will be added here ${SOON}.`,
      ],
      [" [Owner: state the current `E2E_MODE` at launch.]", ""],
      [
        "Cloudflare's own retention: [link to Cloudflare's privacy policy]",
        "Its own retention is in [Cloudflare's privacy policy](https://www.cloudflare.com/privacypolicy/)",
      ],
      ["**Our server host** [provider, country]", "**Our server host** (to be named before launch)"],
      ["**Backup storage** [provider, country]", "**Backup storage** (to be named before launch)"],
      ["**Email provider** [provider] (only if you use email sign-in)", "**Email provider**, only if you use email sign-in (to be named before launch)"],
      [
        `[Owner: international transfers, e.g. "Our server is in [country]. When data goes outside the EU/UK we rely on [adequacy decisions / standard contractual clauses]."]`,
        `Where our server is, and how your data is protected if it leaves your country, will be added here ${SOON}.`,
      ],
      ["until then write to [privacy@stexx.gay])", "until then, ask through [Support](/support), where the conversation is public, so don't include personal details)"],
      [
        "[EU/UK: you also have the right to object, to restrict processing, and to complain to your data protection authority, e.g. ….]",
        "In the EU and UK you also have the right to object, to restrict processing, and to complain to your data protection authority.",
      ],
      ["Settings → [your name] → Subscriptions", "Settings → your name → Subscriptions"],
      ["[privacy@stexx.gay] · [postal address]", `Contact details will be added here ${SOON}. Until then, see [Support](/support).`],
    ],
  },
  terms: {
    source: "terms.md",
    title: "Terms of Service",
    description: "The terms for using the Stexx app and service. Draft.",
    notice: draftNotice("You aren't agreeing to anything by reading it."),
    blanks: [
      ["*Last updated: [date]*\n\n", ""],
      ["[legal entity name, address] (\"Stexx\", \"we\")", `the company that runs Stexx, which will be named here ${SOON} ("Stexx", "we"),`],
      // /safety doesn't exist yet. Drop this entry when it does.
      ["read our [safety tips](https://stexx.gay/safety), meet in public first", "meet in public first"],
      ["Settings → [your name] → Subscriptions", "Settings → your name → Subscriptions"],
      [" [Owner: trademark wording.]", ""],
      [
        "[Owner and lawyer: limitation of liability, indemnity and consumer-law carve-outs suited to the countries Stexx launches in. Nothing in these terms limits liability that can't be limited by law, or your rights as a consumer.]",
        `This section will be completed ${SOON}. Nothing in these terms limits liability that can't be limited by law, or your rights as a consumer.`,
      ],
      [
        "[Owner and lawyer: governing law, courts or dispute resolution, and anything consumer law in your launch countries requires.]",
        `This section will be completed ${SOON}.`,
      ],
      ["[support@stexx.gay] · [postal address]", `Contact details will be added here ${SOON}. Until then, see [Support](/support).`],
    ],
  },
  guidelines: {
    source: "community-guidelines.md",
    title: "Community Guidelines",
    description: "How people are expected to treat each other on Stexx, and how reporting and blocking work. Draft.",
    notice: draftNotice("It describes how the app will work."),
    blanks: [
      ["*Last updated: [date]*\n\n", ""],
      ["[contact support]", "[contact support](/support)"],
      [` [Owner: confirm the review time you can commit to, e.g. "We aim to review reports within 24 hours."]`, ""],
      [" [Owner: how someone can appeal a decision, e.g. by writing to support@stexx.gay.]", ` How to appeal a decision will be added here ${SOON}.`],
      ["[support@stexx.gay]", "See [Support](/support)."],
    ],
  },
  support: {
    title: "Support",
    description: "How to reach the people building Stexx.",
    markdown: `# Support

Stexx isn't out yet, so there are no accounts to help with. You can still reach the people building it.

## Ask a question

Find us on X at [@stexxapp](https://x.com/stexxapp). Replies there are public, so leave out anything you wouldn't want strangers to read.

## Report a bug or suggest something

Open an issue on [GitHub](https://github.com/slayyer-media/stexx/issues). Issues are public too: no real names, locations or private photos, please.

## Email

A support address will be added here ${SOON}.

## If someone is in danger

Contact your local emergency services first. We can't respond to emergencies.
`,
  },
};

function fill(name: string, page: Page, text: string): string {
  for (const [draft, shown] of page.blanks ?? []) {
    if (text.split(draft).length !== 2) throw new Error(`${name}: expected exactly one match in the draft for: ${draft}`);
    text = text.replace(draft, () => shown);
  }
  // Anything in brackets that isn't a Markdown link is an unfilled blank.
  const left = text.match(/\[[^\]]*\](?!\()/);
  if (left) throw new Error(`${name}: no entry in \`blanks\` for: ${left[0]}`);
  return text;
}

async function render(name: string, page: Page): Promise<string> {
  let md = page.markdown ?? (await Bun.file(join(legal, page.source!)).text());
  // The drafts open with a note to the owner; visitors get page.notice instead.
  if (page.source) {
    const without = md.replace(/^(# .+\n\n)(?:>.*\n)+\n/, "$1");
    if (without === md) throw new Error(`${name}: the draft's opening note has moved`);
    md = without;
  }
  md = fill(name, page, md)
    .replaceAll("](community-guidelines.md)", "](/guidelines)")
    .replaceAll("](privacy-policy.md)", "](/privacy)")
    .replaceAll("](terms.md)", "](/terms)");
  if (page.notice) md = md.replace(/^(# .+\n\n)/, (h) => `${h}> ${page.notice}\n\n`);
  const relative = md.match(/\]\((?!https:\/\/|\/)[^)]*\)/);
  if (relative) throw new Error(`${name}: link only works inside the repo: ${relative[0]}`);

  const body = Bun.markdown
    .html(md)
    // Keyboard users need to be able to scroll a wide table.
    .replaceAll("<table>", '<div class="scroll" tabindex="0" role="region" aria-label="Table"><table>')
    .replaceAll("</table>", "</table></div>")
    .replaceAll('<a href="https://', '<a rel="noreferrer" href="https://');

  return `<!doctype html>
<!-- Generated by site/build.ts${page.source ? ` from docs/legal/${page.source}` : ""}. Edit that, not this. -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${page.title} · Stexx</title>
<meta name="description" content="${page.description}">
<meta name="color-scheme" content="dark">
<meta name="theme-color" content="#050608">
<link rel="canonical" href="https://stexx.gay/${name}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>
  :root { color-scheme: dark; --ink: #050608; --frost: #E8EEF5; --text: #BAC3CF; --steel: #98A3B2; --rim: #A78BFF; --line: rgba(255,255,255,.12); }
  * { box-sizing: border-box; min-width: 0; }
  body { margin: 0; background: var(--ink); color: var(--text); font: 17px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; overflow-wrap: break-word; }
  header, main, footer { max-width: 46rem; margin: 0 auto; padding: 24px max(24px, env(safe-area-inset-right)) 24px max(24px, env(safe-area-inset-left)); }
  .home { display: inline-flex; align-items: center; min-height: 44px; color: var(--frost); font-size: 26px; font-weight: 700; letter-spacing: -.04em; text-decoration: none; }
  h1, h2, h3, strong, th { color: var(--frost); }
  h1 { margin: 0 0 20px; font-size: clamp(34px, 6vw, 46px); line-height: 1.1; letter-spacing: -.03em; }
  h2 { margin: 44px 0 10px; font-size: 24px; line-height: 1.25; }
  h3 { margin: 30px 0 8px; font-size: 19px; }
  p, ul, ol { margin: 0 0 16px; }
  ul, ol { padding-left: 1.3em; }
  li { margin-bottom: 8px; }
  a { color: #C4B2FF; text-underline-offset: 3px; }
  a:focus-visible, .scroll:focus-visible { outline: 3px solid var(--rim); outline-offset: 3px; border-radius: 4px; }
  blockquote { margin: 0 0 28px; padding: 16px 20px; border: 1px solid rgba(167,139,255,.45); border-radius: 14px; background: #12101F; }
  blockquote p { margin: 0; }
  .scroll { overflow-x: auto; margin: 0 0 20px; }
  table { width: 100%; min-width: 38rem; border-collapse: collapse; font-size: 15px; line-height: 1.5; }
  th, td { padding: 12px 16px 12px 0; border-bottom: 1px solid var(--line); text-align: left; vertical-align: top; }
  footer { display: flex; flex-wrap: wrap; gap: 0 20px; margin-top: 24px; border-top: 1px solid var(--line); font-size: 15px; }
  footer a { display: inline-flex; align-items: center; min-height: 44px; color: var(--steel); }
</style>
</head>
<body>
<header><a class="home" href="/">stexx</a></header>
<main>
${body.trim()}
</main>
<footer><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="/guidelines">Guidelines</a><a href="/support">Support</a></footer>
</body>
</html>
`;
}

const check = process.argv.includes("--check");
let stale = false;
for (const [name, page] of Object.entries(pages)) {
  const path = join(site, `${name}.html`);
  const html = await render(name, page);
  if (!check) await Bun.write(path, html);
  else if (!(await Bun.file(path).exists()) || (await Bun.file(path).text()) !== html) {
    console.error(`site/${name}.html is out of date: run \`bun site/build.ts\` and commit the result`);
    stale = true;
  }
}
if (stale) process.exit(1);
console.log(check ? "site pages match their sources" : `wrote ${Object.keys(pages).length} pages`);
