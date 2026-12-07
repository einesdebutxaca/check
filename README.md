# Check an eina de butxaca

A page that checks a `.tool` file (a tool's folder, zipped) the way the [Eines de Butxaca](https://einesdebutxaca.cat)
app does before installing it: the manifest and icon, the files under `topics/`, that every
`schema.json` is a JSON Schema and every `validate.js` and `notify.js` loads and exports its
function, and that every short-lived message type's `schema.json`
(`topics/<type>/ephemeral/<name>/`) is a JSON Schema. If a `schema.json` has `examples`, each must match
the schema.

To test the rules themselves, a tool can carry a `checks.json` at its root (the app ignores it):
for each topic type, operations written one after the other, each depending on all those accepted
before it. Each must be accepted, or refused if the step says `"refused": true`. A step may name
itself (`name`), which is also its hash, so later ones can refer to it by that name in their payload;
and it may say who wrote it (`author`).

```json
{
  "polls": [
    { "name": "poll", "author": "marta", "type": "create-poll", "payload": { "question": "Sopar?", "options": ["Dijous", "Divendres"] } },
    { "author": "joan", "type": "vote", "payload": { "poll": "poll", "option": 1 } },
    { "author": "joan", "type": "close-poll", "payload": { "poll": "poll" }, "refused": true },
    { "author": "marta", "type": "close-poll", "payload": { "poll": "poll" } }
  ]
}
```

Without `checks.json`, `validate.js` is still tried on made-up operations (see below), but
nothing checks that it refuses what the tool means it to.

Everything runs in the browser; nothing is uploaded. Open it, pick the file, or pass
`?url=<its address>`. The result is in `#result`, whose `data-status` ends as `valid` or `invalid`,
and in the console as JSON.

The checks mirror `crates/tool` and `src-tauri/src/tools.rs` in einesdebutxaca; keep them in
step.

## Made-up operations

Besides `checks.json`, the page makes up a few hundred operations from each operation type's
schema, one after the other, and runs `validate.js` on each, as the app would. It does so in a
worker that, like QuickJS in the app, has no `Date`, `Intl`, network or timers. It reports what
no rule should do:

- uses `Math.random`, or gives two answers for the same operation;
- uses something it does not have in the app, such as `Date`;
- does not finish within 3 seconds (the app runs out of steps and refuses it);
- accepts an operation that refers to one that does not exist, or to one of the wrong type.

The last needs the schema to say where an operation refers to another one. Mark such a string with
`"refersTo"` and the operation type it holds the hash of, or a list of them. The app ignores it;
the page checks the names exist in the same topic type, and fills these fields with the hashes
of earlier operations, mostly of the right type, sometimes of another type or of none at all:

```json
{
  "type": "object",
  "required": ["poll", "option"],
  "properties": {
    "poll": { "type": "string", "refersTo": "create-poll" },
    "option": { "type": "integer", "minimum": 0 }
  }
}
```

It also notes when `validate.js` throws on an operation whose references are fine, returns
something other than `true` or `false`, or refuses every operation of a type. Payloads come
from the schema (`type`, `properties`, `required`, `items`, `enum`, `const`, lengths, bounds,
`$ref`, `oneOf`, `anyOf`, `allOf`), and from its `examples` now and then, so a schema with a
`pattern` should have examples. The run is the same every time; `?seed=<number>` tries
another one.
