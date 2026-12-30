# 栖-自传体记忆系统 · Qi

A local JavaScript library for tracing a memory back to a particular edition. A person may remember going to the coast and still be unsure why. What happens if the score that suggested a concert has the wrong year?

Use Node.js 22.13 or later. From the repository root, run the following offline examples without credentials or a model.

```sh
node tools/check-source.mjs
node examples/last-song.mjs
node examples/tide-mark.mjs
```

The first example keeps the original wording after a change of mind. The second writes a fictional notebook in a temporary directory and removes it on exit. Lines 1 and 4 remain active. Lines 2 and 3 become tentative, including the conclusion that depends on another conclusion. The author's explicit `based_on` references require exact editions. A `read_with` link just helps the reader turn the page.

### The seaside bookshop · 0.45

Open [the offline reader](examples/bookshop.html) after downloading the repository, or run `node examples/bookshop.mjs`. Eight fictional letters and one replay with a record hidden show how negation, reported speech and first-person feelings affect retrieval. Indirect negation can still leave a positive keyword. These are retrieved excerpts, before any model response.

Run `node experiments/inbox-scale.mjs 1000` for the small [mailbox experiment](experiments/README.md). The million-row run is opt-in. It writes about 370 MB of synthetic records to temporary storage and has a 12-second limit per lookup.

Start with [the runnable example](examples/tide-mark.mjs) and [the module API](src/autobiography/index.mjs). Run `npm test` for the local tests and `npm run verify` for the 43 reference comparisons. The expected results remain fixed. The package version is 0.45.0 at the repository root. The embedded module retains its own earlier metadata.

Use separate test storage. The host must decide who may read and write, filter current access even for historical queries and recheck permissions before delivery. A local status change cannot retract a copy already sent elsewhere. Read the [origin notes](ORIGINS.md) before enabling optional network adapters.
