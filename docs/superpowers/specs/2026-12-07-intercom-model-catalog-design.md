# Approve: provider, model and effort from known lists (#110)

## Goal

In the Approve form you pick a provider, then a model, then an effort, each from a drop-down list of known values.
The server keeps the lists and refuses values that are not in them. An unknown model or effort no longer reaches
the harness, which would exit at start.

## Catalog (server)

`server/src/catalog.ts` exports `CATALOG`, the only place the lists live:

```ts
type ModelEntry = { id: string | null; label: string; efforts: string[] };   // id null = the harness's default model
type Provider = { harness: 'claude-code' | 'codex'; label: string; models: ModelEntry[] };
export const CATALOG: Provider[];
export function checkChoice(harness: string, model: string | null, effort: string | null): string | null; // error text or null
```

Starting data:

- Claude Code (`claude-code`), efforts for every entry: `low, medium, high, xhigh, max`. These are the values
  `claude --help` lists for `--effort`. The current models all accept all five.
  - `null` "Default"
  - `claude-fable-5-2` "Fable 5.2"
  - `claude-opus-5-5` "Opus 5.5"
  - `claude-sonnet-5-5` "Sonnet 5.5"
  - `claude-haiku-5-5` "Haiku 5.5"
- Codex (`codex`). Taken from `codex debug models` (codex-cli 0.174.0), visible models only, in its order, with each
  model's `supported_reasoning_levels`:
  - `null` "Default": `low, medium, high, xhigh` (the levels every listed model accepts)
  - `gpt-6.2-sol` "GPT-6.2 Sol": low, medium, high, xhigh, max, ultra
  - `gpt-6.2-astra` "GPT-6.2 Astra": low, medium, high, xhigh, max, ultra
  - `gpt-6-astra` "GPT-6 Astra": low, medium, high, xhigh, max, ultra
  - `gpt-6.1-sol` "GPT-6.1 Sol": low, medium, high, xhigh, max, ultra
  - `gpt-6.1-terra` "GPT-6.1 Terra": low, medium, high, xhigh, max, ultra
  - `gpt-6-sol` "GPT-6 Sol": low, medium, high, xhigh, max, ultra
  - `gpt-6-luna` "GPT-6 Luna": low, medium, high, xhigh, max
  - `gpt-5.6-sol` "GPT-5.6 Sol": low, medium, high, xhigh, max, ultra
  - `gpt-5.6-terra` "GPT-5.6 Terra": low, medium, high, xhigh, max, ultra
  - `gpt-5.6-luna` "GPT-5.6 Luna": low, medium, high, xhigh, max
  - `gpt-5.5` "GPT-5.5": low, medium, high, xhigh

An effort of `null` always means "the model's default" and is always allowed. A model entry whose `efforts` is empty
offers no effort.

`checkChoice` returns null when the harness is in the catalog, the model is `null` or one of that harness's ids,
and the effort is `null` or in that model's `efforts`. Otherwise it returns one sentence naming the allowed values,
for example `model x is not known for codex; choose one of: gpt-6.2-sol, …`.

## Server

- `GET /api/v1/board` adds `catalog: CATALOG` to its reply.
- `approveCard` validates the resulting harness, model and effort with `checkChoice`, and answers 400 `bad_request`
  with its text. The resulting values are the request's value where one was given, else the card's. It validates only
  when the request sets at least one of harness, model or effort. Re-approving an old card only to change its target
  therefore still works when the card holds a value the catalog no longer has.
- Replace the `HARNESSES` list in cards.ts with the catalog's harnesses.
- Tests in `server/test/`:
  - the board reply carries the catalog;
  - approve accepts a valid combination;
  - approve refuses an unknown model, an effort the model lacks, and a model from the other harness (a harness
    change with the old model kept);
  - a target-only re-approve of a card holding an unknown model still succeeds.

## CLI

`cli/intercom.mjs` needs no new command. The server's 400 text is shown as is. Update the `approve` usage line only if
it lists values.

## Panel (mod/intercom)

- `board.js`:
  - pure helpers for the cascade, node-tested in `test/board.test.mjs`:
    - `providerOf(catalog, harness)`;
    - `modelChoices(catalog, harness, current)`: the catalog's models; when `current` (the card's model) is not in
      them, it is added at the end as `{ id: current, label: "<current> (not in list)", efforts: [] }`, so opening
      the form never loses it;
    - `effortChoices(catalog, harness, modelId)`;
    - `fixChoice(catalog, sel)`. After a provider change it resets the model to Default and the effort to Default.
      After a model change it keeps the effort only if the new model offers it.
  - When `catalog` is missing (an older server), fall back to today's free-text fields.
- `board-view.js`:
  - `BoardView.refresh` keeps `data.catalog` as `this.catalog`.
  - `approveForm` shows three labelled drop-downs in this order: **Provider**, **Model**, **Effort**. Effort is
    hidden when the selected model has no efforts.
  - A drop-down is a trigger row (`Label: value ▾`) that toggles an inline list of options under it, in the form's
    flow and not a popup, the same way the Start form's machine and space lists are drawn. Only one list is open at a
    time. Picking an option closes it.
  - Labels follow #107's style.
  - The target buttons stay, and get a **Done when** label.
  - `doApprove` sends `--harness`, plus `--model`/`--effort` when changed. Default sends an empty value, which clears
    it, as today.
- With no catalog, the model and effort inputs and `approveInputs()` stay as they are.
- `herdr-app` is not installed here. Check every builder you use against `mod/intercom/gpui-kit.d.ts`.

## Docs

- README: one sentence on the Approve lists, and on where to add a model: `server/src/catalog.ts`, then redeploy the
  server.
- deploy/README: the same sentence under Upgrade.
