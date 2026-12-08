# Check an eina de butxaca

A page that checks a `.tool` file (a tool's folder, zipped) the way the [Eines de Butxaca](https://einesdebutxaca.cat)
app does before installing it: the manifest and icon, the files under `topics/`, that every
`schema.json` is a JSON Schema and every `validate.js` and `notify.js` loads and exports its
function, and that every short-lived message type's `schema.json`
(`topics/<type>/ephemeral/<name>/`) is a JSON Schema.

To test the rules themselves, a tool can carry a `scenarios.json` at its root, which the app
plays too before installing: for each topic type, operations written one after the other, each depending on all those accepted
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

Without `scenarios.json`, only the schemas are checked, not what `validate.js` decides. The tools
server (`crates/tools-server` in einesdebutxaca, at https://tools.einesdebutxaca.cat) checks more: it
also tries every `validate.js` on operations it makes up from the schemas.

Everything runs in the browser; nothing is uploaded. Open it, pick the file, or pass
`?url=<its address>`. The result is in `#result`, whose `data-status` ends as `valid` or `invalid`,
and in the console as JSON.

The checks mirror `crates/tool` in einesdebutxaca; keep them in step.
