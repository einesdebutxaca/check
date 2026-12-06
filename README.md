# Check an eina de butxaca

A page that checks a `.tool` file (a tool's folder, zipped) the way the [Eines de Butxaca](https://einesdebutxaca.cat)
app does before installing it: the manifest and icon, the files under `topics/`, that every
`schema.json` is a JSON Schema and every `validate.js` and `notify.js` loads and exports its
function. If a `schema.json` has `examples`, each must match the schema.

To test the rules themselves, a tool can carry a `checks.json` at its root (the app ignores it):
for each topic type, operations written one after the other, each depending on all those accepted
before it. Each must be accepted, or refused if the step says `"refused": true`. A step may name
itself (`name`) so later ones can point at it (`refs`), and say who wrote it (`author`).

```json
{
  "polls": [
    { "name": "poll", "author": "marta", "type": "create-poll", "payload": { "question": "Sopar?", "options": ["Dijous", "Divendres"] } },
    { "author": "joan", "type": "vote", "payload": { "option": 1 }, "refs": ["poll"] },
    { "author": "joan", "type": "close-poll", "payload": {}, "refs": ["poll"], "refused": true },
    { "author": "marta", "type": "close-poll", "payload": {}, "refs": ["poll"] }
  ]
}
```

Without `checks.json`, only the schemas are checked, not what `validate.js` decides.

Everything runs in the browser; nothing is uploaded. Open it, pick the file, or pass
`?url=<its address>`. The result is in `#result`, whose `data-status` ends as `valid` or `invalid`,
and in the console as JSON.

The checks mirror `crates/tool` and `src-tauri/src/tools.rs` in einesdebutxaca; keep them in
step.
