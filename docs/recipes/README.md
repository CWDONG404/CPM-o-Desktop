# Recipes

A **recipe** is a named bundle of settings for one duplex deployment: dialect, reference audio,
checkpoint profile, unit policy, which foreground tools are on, and — optionally — the prompts.
Getting these wrong is the usual reason a duplex model connects, listens, and then says nothing at
all, so they travel together rather than as fifteen fields you set by hand.

`o5-recipes.catalog.json` here is a **sample catalogue**: four recipes — a v5 deployment (the
default entry, and the dialect a fresh installation starts on), a v4 deployment, a v3 deployment,
and a simple realtime one — with no endpoint, credential or deployment-specific path in them. Copy
its shape; the values are starting points, not tuned settings. It is documentation: the
catalogue the application actually ships and reads is the one under
`packages/core/src/plugins/o5-adapter/assets/` described below.

## Where a catalogue comes from

Settings › Models › *pull native recipe* reads a catalogue from one of:

- **the application itself** — `packages/core/src/plugins/o5-adapter/assets/builtin-recipes.catalog.json`
  ships inside the app and is read with no network at all. It is the fallback: the sources below are
  preferred whenever they are usable, and this one is what the dialog selects when none of them is —
  so the entry always has something to offer. Edit that file to change what your build ships;
- **a URL** you give it — any host that serves the JSON below;
- **the deployment itself** — a v4 deployment reports its own profile and session defaults, which
  the client converts into a one-recipe catalogue;
- **a configuration service**, if you run one.

Whatever the source, the client previews every field before writing anything: it shows the current
value, the new value, and the group each field belongs to, and you apply by group. A field the
running version does not know about is rejected individually and labelled as such — one unknown key
does not invalidate the catalogue.

## Format

```jsonc
{
  "version": 1,
  "recipes": [
    {
      "id": "example-duplex-v5",   // ^[a-z0-9][a-z0-9._-]{0,63}$, unique within the catalogue
      "label": "…",                // required, ≤ 80 chars — what the list shows
      "description": "…",          // optional, ≤ 2000
      "default": true,             // optional; the first one wins and is sorted to the top
      "values": { "<namespace>.<key>": <value> },   // required, 1–100 entries
      "notes": "…"                 // optional, ≤ 4000 — shown under the preview
    }
  ]
}
```

At most 50 recipes. Unknown fields, on the root and on a recipe, are ignored on purpose: a newer
catalogue carrying extra explanatory fields still parses on an older client. An invalid recipe is
skipped with a warning and the rest of the catalogue stays usable; only a catalogue that is not an
object, has no `recipes`, or whose recipes are *all* invalid fails outright.

Keys in `values` are `<config namespace>.<key>` — the same keys as
[config-reference.md](../config-reference.md).

## Two rules worth repeating

**Endpoints and credentials are not part of a recipe.** The connection address lives with the saved
endpoint in the settings page, and keys never travel in a catalogue. A recipe describes how to talk
to a model, not where it is or who you are.

**Some fields belong to the checkpoint, not to you.** The shell text in `systemSegments`, the
checkpoint profile id and the reference audio are properties of the deployment's trained
checkpoint. Copying them from someone else's deployment is the fastest way to a model that hears
you and stays silent. The v3 sample therefore leaves the shell text out entirely, and the v4 sample
leaves the profile empty, which means "follow whatever the deployment reports".

The v5 sample goes further still, because the dialect does: it carries no reference audio at all.
A v5 session picks one of the deployment's own voices by language — `ref_audio_lang=zh` or `=en` on
the connection URL, written in a recipe as `o5-adapter.refAudioLang` — and uploads nothing. The two
reference-audio paths are therefore left out of that recipe rather than blanked, and setting them
has no effect on v5.
