# Check an eina de butxaca

A page that checks a tool's zip the way the [Eines de Butxaca](https://einesdebutxaca.cat)
app does before installing it: the manifest and icon, the files under `topics/`, that every
`schema.json` is a JSON Schema and every `validate.js` and `notify.js` loads and exports its
function. If a `schema.json` has `examples`, each must match the schema and pass `validate.js`.

Everything runs in the browser; nothing is uploaded. Open it, pick the zip, or pass
`?url=<zip>`. The result is in `#result`, whose `data-status` ends as `valid` or `invalid`,
and in the console as JSON.

The checks mirror `crates/tool` and `src-tauri/src/tools.rs` in einesdebutxaca; keep them in
step.
