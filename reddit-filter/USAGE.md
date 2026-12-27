# Using reddit-filter

How to use the filter day to day: what you see in the browser, how to write rules, how to steer the
classifier, and what to check when something looks wrong. For installation see the
[README](README.md#setup).

* [In the browser](#in-the-browser)
* [Writing rules](#writing-rules)
* [Rule cookbook](#rule-cookbook)
* [Classifier instructions](#classifier-instructions)
* [Repeat limits](#repeat-limits)
* [Profiles for each person](#profiles-for-each-person)
* [What it costs](#what-it-costs)
* [Troubleshooting](#troubleshooting)

## In the browser

Read Reddit as usual, signed in as yourself. Voting, commenting and posting are untouched; the filter
only changes which feed posts are displayed.

| What you see | What it means |
| --- | --- |
| A post is simply not there | It was hidden by a rule, the classifier, or a repeat limit. |
| New posts are blank for a moment | They are waiting for the server's first answer (at most 0.4 s). |
| A post is dimmed | The classifier is still reading it. It settles within a few seconds. |
| A pill at the bottom left: **N hidden** | The filter is working, and hid N posts on this page. |
| No pill | Nothing was hidden, or the server could not be reached. With the extension, the toolbar button tells you which. |
| **!** on the extension's toolbar button | The last request to the server failed, so posts are shown unfiltered. |

Only feeds are filtered: Home, Popular, All and subreddit listings. A post you open, and its comments,
are never touched. Ads in the feed are hidden.

### The extension's toolbar button

Tap it (on Android: menu, *Extensions*, *reddit-filter*) to see whether the server answers, as whom this
browser is connected, and whether the classifier is running, paused or out of budget. The checkbox there
turns filtering off and on in this browser at once, without reloading the page. *Settings* connects or
disconnects the browser. The userscript has none of this; it is switched off in Violentmonkey.

### Flagging a low-quality post

Open a post's three-dot menu and tap **Low quality**. The post disappears for you, and it becomes an
example for the classifier: with [general instructions](#instructions-for-every-subreddit), for new posts
everywhere, otherwise for new posts in that subreddit. Reddit is told nothing. To undo it, tap the
**N hidden** pill and then **show this** on the post.

### Reviewing and correcting

Tap the **N hidden** pill. Hidden posts come back, outlined, each with the reason it was hidden:

* `subreddit /anime/i`, `domain dailybeast.com`, `title ...`: the fixed rule that matched;
* `classifier: ...`: the classifier's reading of your instructions;
* `repeat: <topic>`: you have already been shown enough posts on that topic.

Each hidden post has a **show this** button, and each visible post a **hide this** button. A correction:

* applies to that post, for you, from then on, whatever the rules say;
* is given to the classifier as an example for new posts in that subreddit, or everywhere if you have
  [general instructions](#instructions-for-every-subreddit) (your most recent 20, that subreddit's first).

Tap the pill again to leave review mode. If a fixed rule is hiding too much, a correction only fixes
that one post; fix the rule itself (or add an exception, below).

### What was hidden lately

`https://reddit-filter.<domain>/history` lists the posts hidden from you in the last 7 days, from all your
browsers, each with when, the subreddit and the reason. It needs [signing in with Google](README.md#setup).
You see only your own list. A post is listed once, with the time and reason it was first hidden.

### If the server is unreachable

Everything is shown, unfiltered. After two failed attempts the client stops waiting on the server for a
minute at a time, so pages do not feel slower. This is also what happens on a phone away from home if
the service is only reachable from your home network.

## Writing rules

All rules are in one file on the server: `${CONTAINERS}/reddit-filter/config/config.json`. Save it and
the change applies within a couple of seconds; nothing needs restarting and the browsers need no
update. If an edit is invalid, the previous rules stay in force and `./mb logs reddit-filter` says what
is wrong and where, for example `defaults.hide.titles[0]: "/(x/" is not a valid regular expression`.

```json
{
  "defaults": {
    "hide": { "subreddits": [], "domains": [], "titles": [], "flairs": [], "authors": [] },
    "keep": { "subreddits": [], "domains": [], "titles": [], "flairs": [], "authors": [] },
    "instructions": "what you do not want to see in any subreddit, in plain English",
    "subreddits": {
      "<subreddit name>": {
        "instructions": "what you do not want to see here, in plain English",
        "general": true,
        "repeat": { "limit": 2, "days": 7 },
        "hide": { "domains": [], "titles": [], "flairs": [], "authors": [] },
        "keep": { "domains": [], "titles": [], "flairs": [], "authors": [] }
      }
    }
  },
  "users": {
    "<name from REDDIT_FILTER_USERS or REDDIT_FILTER_TOKENS>": { "hide": {}, "keep": {}, "instructions": "", "subreddits": {} }
  }
}
```

Every key is optional. `hide` lists what to hide. `keep` lists exceptions: a post that matches a
`keep` rule is always shown and is never sent to the classifier.

### Patterns

| You write | It matches |
| --- | --- |
| `"politics"` in `subreddits` or `authors` | exactly that name, any case |
| `"irishstar.com"` in `domains` | that site and its subdomains (`www.irishstar.com`) |
| `"which wheel"` in `titles` or `flairs` | that text anywhere in the title or flair, any case |
| `"/.../flags"` anywhere | a regular expression |

Regular expressions are case-sensitive unless you add the `i` flag. Inside JSON a backslash is written
twice: the pattern `\bslams\b` is `"/\\bslams\\b/i"`.

### The order of decisions

For each post, the first of these that applies decides:

1. your own correction for that post;
2. a `keep` exception;
3. a `hide` rule;
4. the classifier's verdict, where there are `instructions`;
5. the repeat limit;
6. otherwise the post is shown.

Steps 1 to 3 cost nothing and are instant. Only posts that reach step 4 are sent to the model.

## Rule cookbook

**Hide one subreddit.**

```json
"hide": { "subreddits": ["politics"] }
```

**Hide a family of subreddits about India, without losing Indiana.** The obvious `"/^india/i"` has two
problems: it also hides r/Indiana, r/indianapolis and r/indianajones, and it misses names where India
comes later, such as r/AskIndia or r/developersIndia. Use:

```json
"hide": { "subreddits": ["/[Ii]ndia(?!na)/"] },
"keep": { "subreddits": ["IndianCountry"] }
```

* `[Ii]ndia` matches "India" or "india" anywhere in the name: r/india, r/IndiaSpeaks, r/IndianGaming,
  r/AskIndia, r/TwoXIndia, r/unitedstatesofindia.
* `(?!na)` skips names where it is followed by a lower-case "na": r/Indiana, r/indianapolis,
  r/IndianaUniversity, r/indianajones. There is no `i` flag on purpose, so r/IndianArmy (capital A, a
  new word) is still matched.
* `keep` handles the names no pattern can tell apart. r/IndianCountry is a Native American community;
  add any others you run into, using **show this** in review mode to spot them.
* A name pattern cannot catch subreddits about India that do not have the word in their name (city and
  regional subreddits, for example). List those by name as you meet them.

**Hide subreddits that start with, or contain, a word.**

```json
"hide": { "subreddits": ["/^gta/i", "/anime/i"] }
```

`^` anchors to the start of the name, so `/^gta/i` matches r/gtaonline and r/GTA6 but not r/vintagegta.

**Hide links to sites you consider junk.**

```json
"hide": { "domains": ["irishstar.com", "dailybeast.com"] }
```

**Hide clickbait wording.** `\b` marks a word boundary, so "slams" does not match "Islamabad".

```json
"hide": { "titles": ["/\\b(quietly|slams|destroys)\\b/i"] }
```

**Let a trusted source through a title rule.**

```json
"keep": { "domains": ["apnews.com", "reuters.com"] }
```

**Rules for one subreddit only.** Hide memes in r/iRacing, and always keep its release notes, whatever
the classifier or the title rules would say:

```json
"subreddits": {
  "iracing": {
    "hide": { "flairs": ["meme"] },
    "keep": { "flairs": ["Release Notes"] }
  }
}
```

**Hide one author everywhere.**

```json
"hide": { "authors": ["some_username"] }
```

## Classifier instructions

Give a subreddit `instructions` and the classifier reads each new post's title and flair there and
hides the ones your instructions describe.

```json
"subreddits": {
  "iracing": {
    "instructions": "Hide beginner questions (which wheel, pedals or rig to buy, is it worth it, how do I get started) and recurring complaints about pricing, netcode or protests. Keep news, releases, results, setups and anything technical."
  }
}
```

What works well:

* **Describe kinds of post, with examples in brackets.** "Beginner questions (which wheel to buy, is it
  worth it)" is clearer to the model than "low-quality posts".
* **Say what to keep as well.** It marks the boundary. When the instructions do not clearly cover a
  post, the classifier shows it.
* **Correct it instead of rewriting.** Use **show this** and **hide this** for a week before touching the
  wording; your corrections are sent along as examples.
* **Use fixed rules for anything mechanical.** A flair, a domain or an exact phrase is cheaper and more
  predictable as a `hide` or `keep` rule.

The classifier sees the subreddit name, your instructions, your recent corrections there, and each
post's title, flair, type and link domain. It does not see post bodies, comments, usernames or anything
about your account. Changing the instructions makes it re-read the posts currently in your feed.

### Instructions for every subreddit

`instructions` next to `hide` and `keep`, outside `subreddits`, apply to every post in your feed:

```json
"users": {
  "me": {
    "instructions": "Hide low-effort posts: trolling, ragebait, engagement bait (polls, \"thoughts?\"), clickbait titles that do not say what the post is about. Judge by what the subreddit is for. When unsure, keep it.",
    "subreddits": {
      "iracing": { "instructions": "Also hide beginner questions about which wheel to buy." },
      "funny": { "general": false }
    }
  }
}
```

* A subreddit's own `instructions` are added to them. `"general": false` leaves a subreddit out.
* Under `defaults` they are for everyone; a person's own replace them, and `""` switches them off.
* Every new post in your feeds is then sent to the classifier, so read
  [what leaves your network](README.md#what-leaves-your-network) and [what it costs](#what-it-costs).

## Repeat limits

```json
"subreddits": { "iracing": { "repeat": { "limit": 2, "days": 7 } } }
```

The classifier gives each post a short topic label when it is one more instance of a recurring
question, complaint or theme (`beginner-wheel-choice`, `netcode-complaint`). With the setting above you
are shown the first two posts on a topic in any seven days and later ones are hidden, with the reason
`repeat: <topic>`. One-of-a-kind posts such as news and results get no label and are never counted.

* `repeat` works with or without `instructions`.
* Each person has their own count.
* A decision sticks: a post that was shown to you stays shown when you reload.

## Profiles for each person

`defaults` applies to everyone. Each name under `users` is a name from `REDDIT_FILTER_USERS` or
`REDDIT_FILTER_TOKENS`, and adds to the defaults:

* `hide` and `keep` lists are added to the default lists;
* `instructions` and `repeat` replace the default ones for that person, in general and per subreddit;
* corrections, repeat counts and review are always per person.

```json
{
  "defaults": { "hide": { "subreddits": ["/anime/i"] } },
  "users": {
    "me": { "hide": { "subreddits": ["politics"] }, "keep": { "subreddits": ["IndiaInvestments"] } },
    "partner": { "subreddits": { "iracing": { "instructions": "Hide everything except race results." } } }
  }
}
```

A person with no entry under `users` gets the defaults.

## What it costs

Only posts that reach the classifier cost anything, and each post is classified once. As a rough guide,
in December 2026 a thousand posts from mixed subreddits cost 5 to 10 cents with the default model.

```sh
docker exec reddit-filter node src/cli.ts usage    # per day: calls, posts, tokens in and out, dollars
```

The token counts are the ones the API reports. `REDDIT_FILTER_DAILY_POST_LIMIT` in `.env` caps how many
posts a day are sent (default 3000, counted per UTC day); past the cap, posts are shown unclassified.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Nothing is ever hidden and there is no pill (extension) | The toolbar button says what is wrong: not connected, no answer from the server, or no permission to reach it. |
| The extension says the browser is no longer connected | It was removed at `/connect`, or its owner is no longer in `REDDIT_FILTER_USERS`. Disconnect in *Settings* and connect again. |
| Signing in says "Not on the list" | The Google address shown there is not in `REDDIT_FILTER_USERS`. |
| Every post has two correction bars in review mode | The extension and the userscript are both active. Switch one off. |
| Nothing is ever hidden and there is no pill (userscript) | Is the userscript enabled in Violentmonkey? Does `https://reddit-filter.<domain>/healthz` answer `ok` from that device? Was the script installed from a link with a current token? |
| A rule edit has no effect | `./mb logs reddit-filter` shows either `config: loaded` or why the edit was not applied. |
| A fixed rule hides too much | Review mode shows the exact rule in the reason. Narrow the pattern or add a `keep` exception. |
| The classifier is not hiding what the instructions describe | `docker exec reddit-filter node src/cli.ts check` tests the API key and the request. The log shows `classifier: paused` with the reason if calls are failing. |
| Posts stay dimmed, then appear | The classifier is slow or paused; posts are shown rather than held. See the log. |
| Filtering stopped after a Reddit redesign | See [When Reddit changes its page](README.md#when-reddit-changes-its-page). |
| A phone filters at home but not elsewhere | The service is only reachable from your home network (`EXPOSED_IP_ALLOWLIST`). |
