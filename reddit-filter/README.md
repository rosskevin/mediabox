# reddit-filter

A personal Reddit feed filter. You keep reading reddit.com, signed in as yourself; posts you don't
want are hidden before you see them.

* **Fixed rules** hide subreddits, link domains, title words, flairs and authors, with exceptions for
  what should always be shown. They are instant and free.
* **A classifier** (Claude, through the API) reads the titles in subreddits you give instructions for,
  or in all of them, in plain English, and hides what you describe. It also labels recurring topics, so the tenth
  "which wheel should I buy" post of the week can be hidden after you have seen the first couple.
* **Your corrections** ("show this", "hide this") override everything for that post and are given to
  the classifier as examples.

Everything you maintain is in this service: the rules, the model key, the history. Each browser runs a
thin client, a Firefox extension or a userscript, that reads the feed's post attributes, asks the service
what to hide, and hides it. The service never contacts Reddit and never sees your Reddit login.

```
 Firefox (desktop / Android)                      your server
┌──────────────────────────────┐   POST /v1/filter   ┌──────────────────────────────────┐
│ reddit.com, signed in as you │ ──────────────────▶ │ reddit-filter                    │
│  └ extension (or userscript) │ ◀────────────────── │  rules → cache → classifier      │──▶ Claude API
└──────────────────────────────┘   hide / keep       │  SQLite: verdicts, feedback, use │
                                                      └──────────────────────────────────┘
```

If the service cannot be reached, or the classifier is down or out of budget, posts are shown. Nothing
here can stop Reddit from working.

## Setup

1. **API key (optional).** Without one the service runs on fixed rules only. For the classifier, create
   a key in the Claude Console. Claude Max, Ultra and Team plans include monthly API credits that
   cover this; they are claimed once under *Settings > Billing > API credits* in Claude.

2. **`.env`.** Chain `reddit-filter.yml` onto `COMPOSE_FILE` and set `ANTHROPIC_API_KEY` (or leave it
   empty). Then choose how each person's browsers identify themselves; you can use both:

   * **Sign in with Google** (for the extension). Also chain `reddit-filter-oauth.yml`, which needs the
     `traefik-oauth.yml` setup, and list who may connect. A name can have several addresses.

     ```sh
     REDDIT_FILTER_USERS=me:me@gmail.com,partner:partner@gmail.com
     ```

   * **A token set by hand** (for the userscript, or without single sign-on).

     ```sh
     # one name:token per person; generate each token with: openssl rand -hex 24
     REDDIT_FILTER_TOKENS=me:<token>,partner:<token>
     ```

3. **Directories and rules.** The container runs as `PUID:PGID` and needs to write its database. Use
   your own `CONTAINERS` path and ids if they differ from the defaults shown.

   ```sh
   sudo mkdir -p /containers/reddit-filter/config /containers/reddit-filter/data
   sudo chown -R 1000:1000 /containers/reddit-filter
   cp reddit-filter/config.example.json /containers/reddit-filter/config/config.json
   ```

   Edit `config.json` (see [USAGE.md](USAGE.md#writing-rules)). The names under `users` are the names
   in `REDDIT_FILTER_USERS` and `REDDIT_FILTER_TOKENS`.

4. **Start it.** `./mb update` builds the image, `./mb up` starts it. Then check `./mb logs reddit-filter`.
   After a `git pull` that changes this folder, run the same two commands again.

5. **Check the classifier** with one real call:

   ```sh
   docker exec reddit-filter node src/cli.ts check
   ```

6. **Browsers.** Use one client per browser, not both.

   **Extension** (Firefox 140 or newer, Android 142 or newer). Open this link in Firefox and confirm the
   install. It updates itself from then on.

   <https://github.com/rosskevin/mediabox/releases/download/reddit-filter-extension/reddit-filter.xpi>

   Its settings page opens. Enter `reddit-filter.<your domain>`, tap *Connect*, allow access to the server,
   sign in, check that both pages show the same number, and tap *Allow*. Without single sign-on, paste your
   personal link (below) in the same box instead.

   On Android the link does not install directly. Download the `.xpi`, turn on Firefox's debug menu
   (*Settings > About Firefox*, tap the logo five times), then choose *Install extension from file* in
   *Settings* and pick the download.

   **Userscript.** In each Firefox (desktop and Android), install
   [Violentmonkey](https://addons.mozilla.org/firefox/addon/violentmonkey/), then open your personal link
   and confirm the install:

   ```
   https://reddit-filter.<your domain>/u/<your token>/reddit-filter.user.js
   ```

   The link contains your token, so treat it like a password. Each person uses the link with their own
   token; that is how the service knows whose rules to apply. Violentmonkey re-checks the same link for
   updates, so a later change to the script reaches every browser from the server.

7. **Open Reddit.** When something has been hidden, a small "N hidden" pill appears at the bottom left.
   [USAGE.md](USAGE.md) covers everything from here.

## Using it

[USAGE.md](USAGE.md) is the guide to day-to-day use: what you see in the browser, review mode and
corrections, the rule syntax with a cookbook (including a pattern for a family of subreddits and
exceptions to it), how to write classifier instructions, repeat limits, per-person profiles, cost and
troubleshooting.

The short version: rules live in `${CONTAINERS}/reddit-filter/config/config.json` and are re-read when
the file changes; tap the "N hidden" pill on Reddit to see what was hidden and why, and to correct it.

## Operations

```sh
./mb logs reddit-filter                              # config reloads, classifier pauses and why
docker exec reddit-filter node src/cli.ts usage      # real token counts and cost per day
docker exec reddit-filter node src/cli.ts check      # one live classifier call
curl -H "Authorization: Bearer <token>" https://reddit-filter.<domain>/v1/usage   # same numbers as JSON, plus status
```

* Token counts come from the API's own responses. The dollar figure multiplies them by
  `PRICE_INPUT_PER_MTOK` and `PRICE_OUTPUT_PER_MTOK` (defaults: the list price of the default model).
* `REDDIT_FILTER_DAILY_POST_LIMIT` (default 3000) caps the posts sent to the classifier per UTC day.
  Past it, posts are shown unclassified.
* `https://reddit-filter.<domain>/connect` lists the browsers you connected by signing in, and removes them.
* `https://reddit-filter.<domain>/history` lists what was hidden from you and why. For people in
  `REDDIT_FILTER_USERS`, the server keeps the title and subreddit of each hidden post for 7 days for this.
* A classifier verdict is stored per post, so nothing is classified twice. Verdicts and repeat history
  are pruned after 60 days.
* When the classifier fails, the service pauses it (one minute for a blip, fifteen for a bad key, spent
  credits or a rejected request) and shows posts meanwhile. When the model gives no usable answer for one
  batch, only those posts are shown; they are asked about once more, then left alone.

## What leaves your network

For posts in subreddits that have `instructions` or `repeat`, and only those, the classifier request
contains the subreddit name, your instructions, your recent corrections, and each post's title,
flair, type and link domain. With general `instructions` that is nearly every new post in your feeds, from
every subreddit you read, private ones included; `"general": false` leaves a subreddit out. No usernames, no
Reddit account details, no browsing history. Everything else is decided on your server.

## When Reddit changes its page

Both clients depend on a handful of names in Reddit's feed markup: the `shreddit-feed`, `article`,
`shreddit-post` and `shreddit-ad-post` elements, and the post attributes `post-title`,
`subreddit-name`, `domain`, `author`, `post-type`, `score` and `comment-count`. The *Low quality* menu item
also needs `shreddit-post-overflow-menu`, on a phone `post-overflow-menu-bottom-sheet`, and the ids of the
items in them. They are all in the
`SEL` and `ATTR` objects at the top of `extension/feed.js`, which both clients share. If Reddit renames
them, the client stops finding posts and you see the unfiltered feed. To check, run this in the browser console on
a feed page and compare:

```js
document.querySelector('shreddit-post').getAttributeNames()
```

Edit the two objects and run `./mb update && ./mb up`; browsers with the userscript pick up the change by
themselves. Browsers with the extension need a [new release](#releasing-the-extension) of it.

## Exposure

The service is routed like the other apps (`reddit-filter.<domain>`, behind `exposedAllowList`) but its
API is not behind SSO, because a call made in the background cannot follow an SSO redirect. It protects
itself instead:

* every API call needs a key: a person's token, or the key a browser was given when its owner signed in.
  Keys are never logged, and only a hash of a browser's key is stored;
* request bodies are capped (256 KB, 100 posts) and every field from the page is validated and bounded;
* each token is limited to 600 requests a minute, and classifier spend is capped per day;
* post titles are passed to the model as data, with an instruction never to act on them.

With `reddit-filter-oauth.yml`, two pages, `/connect` and `/history`, are behind SSO. They run on a port of
their own (8081) because they believe the `X-Forwarded-User` header that single sign-on adds; the API port ignores that
header. Do not publish port 8081 or route to it without SSO, and note that other containers on the `web`
network can reach it directly. Only the addresses in `REDDIT_FILTER_USERS` get past them, whoever else your
SSO lets in.

To shut out a browser, remove it at `/connect`. To shut out a person, take them off
`REDDIT_FILTER_USERS` and `./mb up`: their browsers' keys stop working. To rotate a token set by hand,
change it in `.env`, `./mb up`, and reinstall the userscript from the new link.

## Development

Node runs the TypeScript directly; there is no build step and no runtime dependency. The pnpm commands below use
the Node version pinned in `package.json` (`devEngines`), which pnpm downloads, whatever version you have installed.

```sh
cd reddit-filter
pnpm install         # dev tools only: TypeScript, type definitions, Biome, jsdom, web-ext
pnpm check           # everything below; also fixes formatting in place
pnpm check-biome     # lint and format
pnpm check-types
pnpm check-extension # Mozilla's checks on the extension
pnpm test            # rules, pipeline, API client, HTTP server, sign-in, and both clients against a mock feed
pnpm extension       # a throwaway Firefox with the extension, reloaded on every change
CONFIG_PATH=./config.example.json REDDIT_FILTER_TOKENS=me:0123456789abcdef0123 pnpm start
```

The model provider is one interface (`Classifier` in `src/classifier.ts`); the Claude implementation is
a single `fetch`. A client needs two calls, `POST /v1/filter` and `POST /v1/feedback`; the extension also
uses `POST /v1/connect` to collect its key and `GET /v1/usage` for its status display.

`extension/` is loaded as it is, with no build step. `extension/feed.js` holds all the feed logic; the
service pastes it into the userscript when serving it. The extension contains no server address and no key.

To try a local copy in your own Firefox instead of the throwaway one, open
`about:debugging#/runtime/this-firefox`, choose *Load Temporary Add-on* and pick `extension/manifest.json`.
It stays loaded until Firefox is closed.

### Releasing the extension

1. Raise `version` in `extension/manifest.json` and merge to `master`.
2. On GitHub, run *Actions > reddit-filter extension release*.

The workflow runs the checks, has Mozilla sign the extension (unlisted, so it is not on
addons.mozilla.org) and publishes it to the
[`reddit-filter-extension`](https://github.com/rosskevin/mediabox/releases/tag/reddit-filter-extension)
release. The install link stays the same, and installed copies update themselves within about a day.

Mozilla signs each version number once. If a run fails after the *Sign* step, raise the version again
instead of re-running it. The repository must be public, or browsers cannot download the files. Signing
uses the repository secrets `AMO_JWT_ISSUER` and `AMO_JWT_SECRET`, an API key from
[addons.mozilla.org](https://addons.mozilla.org/developers/addon/api/key/).
