// The same checks the app makes before installing a tool (crates/tool and
// src-tauri/src/tools.rs in einesdebutxaca), so a tool that passes here
// installs there. Keep the two in step.
import { unzipSync } from './vendor/fflate/fflate.js';
import { Validator } from './vendor/json-schema/index.js';

const MAX_ZIP_BYTES = 16 * 1024 * 1024;
const GROUP_OP_TYPES = ['create-group', 'add-member', 'remove-member', 'promote', 'demote'];
const USABLE_NAME = /^[a-z0-9-]+$/;

/** Checks a tool's zip: `problems` stop the app from installing it, `notes`
 * are worth fixing but do not. */
export async function checkZip(bytes) {
	const problems = [];
	const notes = [];
	if (bytes.length > MAX_ZIP_BYTES) {
		problems.push(`the zip is ${(bytes.length / 2 ** 20).toFixed(1)} MB; the app takes up to 16 MB`);
		return { problems, notes };
	}
	let entries;
	try {
		entries = unzipSync(bytes);
	} catch (error) {
		problems.push(`this is not a zip the app can open: ${error.message}`);
		return { problems, notes };
	}
	const files = new Map(
		Object.entries(entries).filter(([path]) => !path.endsWith('/')),
	);
	for (const path of files.keys()) {
		if (path.startsWith('/') || path.split('/').includes('..') || path.includes('\\')) {
			problems.push(`${path} is not a path inside the tool`);
		}
	}
	if (!files.has('manifest.json')) {
		const nested = [...files.keys()].find(path => path.endsWith('/manifest.json'));
		problems.push(
			nested
				? `manifest.json must be at the zip's root, but it is at ${nested}: zip the folder's contents, not the folder`
				: 'manifest.json is missing',
		);
		return { problems, notes };
	}
	for (const leftover of ['preview/', '.git/', 'node_modules/']) {
		if ([...files.keys()].some(path => path.startsWith(leftover))) {
			notes.push(`the zip contains ${leftover}, which the tool does not need`);
		}
	}

	const manifest = json(files, 'manifest.json', problems);
	if (manifest) {
		if (typeof manifest.name !== 'string' || typeof manifest.icon !== 'string') {
			problems.push('manifest.json needs a "name" and an "icon", both text');
		} else {
			if (!manifest.name.trim()) notes.push('manifest.json has an empty name');
			if (!files.has(manifest.icon)) {
				problems.push(`the manifest's icon, ${manifest.icon}, is not among the tool's files`);
			}
		}
	}

	for (const [topicType, topic] of topicTypes(files, problems)) {
		const config = topic.config ? json(files, topic.config, problems) : undefined;
		if (!topic.config) {
			problems.push(`topics/${topicType}/topic.json is missing`);
		} else if (config && typeof config.private !== 'boolean') {
			problems.push(`topics/${topicType}/topic.json needs "private": true or false`);
		}
		const isPrivate = config?.private === true;
		for (const [opType, op] of topic.opTypes) {
			const folder = `topics/${topicType}/ops/${opType}`;
			if (GROUP_OP_TYPES.includes(opType)) {
				if (!isPrivate) {
					problems.push(`${opType} is a group operation, and topic type ${topicType} is not private`);
				} else if (op.schema || op.validate) {
					problems.push(`${opType} is a group operation: topic type ${topicType} can only add a notify file for it`);
				}
			} else if (!op.schema || !op.validate) {
				problems.push(`operation type ${opType} of topic type ${topicType} needs both a schema and a validate file`);
			} else {
				await checkRules(files, folder, problems, notes);
			}
			if (op.notify) await loadFunction(files, op.notify, 'notify', problems);
		}
	}
	return { problems, notes };
}

function topicTypes(files, problems) {
	const found = new Map();
	for (const path of files.keys()) {
		if (!path.startsWith('topics/')) continue;
		const [topicType, ...inside] = path.slice('topics/'.length).split('/');
		if (!usableName(topicType, problems)) continue;
		if (!found.has(topicType)) found.set(topicType, { config: undefined, opTypes: new Map() });
		const topic = found.get(topicType);
		if (inside.length === 1 && inside[0] === 'topic.json') {
			topic.config = path;
			continue;
		}
		const [ops, opType, file, ...rest] = inside;
		const kind = { 'schema.json': 'schema', 'validate.js': 'validate', 'notify.js': 'notify' }[file];
		if (ops !== 'ops' || !opType || !kind || rest.length > 0) {
			problems.push(`${path} is not a file a tool can contain under topics/`);
			continue;
		}
		if (!usableName(opType, problems)) continue;
		if (!topic.opTypes.has(opType)) topic.opTypes.set(opType, {});
		topic.opTypes.get(opType)[kind] = path;
	}
	return found;
}

function usableName(name, problems) {
	if (USABLE_NAME.test(name)) return true;
	problems.push(`${name} is not a usable name: use lowercase letters, digits and dashes`);
	return false;
}

async function checkRules(files, folder, problems, notes) {
	const schema = json(files, `${folder}/schema.json`, problems);
	if (schema === undefined) return;
	let validator;
	try {
		validator = new Validator(schema, '2020-12', false);
		validator.validate({});
	} catch (error) {
		problems.push(`${folder}/schema.json: ${error.message}`);
		return;
	}
	const validate = await loadFunction(files, `${folder}/validate.js`, 'validate', problems);
	if (!validate || !Array.isArray(schema.examples)) return;
	// Examples are what the tool writes; each must pass its own rules.
	for (const [index, payload] of schema.examples.entries()) {
		const name = `${folder}/schema.json's example ${index + 1}`;
		const checked = validator.validate(payload);
		if (!checked.valid) {
			problems.push(`${name} does not match the schema: ${checked.errors.map(e => e.error).join('; ')}`);
			continue;
		}
		const op = { hash: 'example', author: 'example', timestamp: 0, type: folder.split('/').pop(), payload, deps: [] };
		try {
			const verdict = validate(op, { get: () => null, getLog: () => [] });
			if (verdict !== true) notes.push(`${name} is refused by validate.js (it returned ${JSON.stringify(verdict)})`);
		} catch (error) {
			problems.push(`validate.js throws on ${name}: ${error.message}`);
		}
	}
}

/** Loads the file as the app does, as a module exporting `name`. */
async function loadFunction(files, path, name, problems) {
	const source = text(files, path, problems);
	if (source === undefined) return undefined;
	if (/^\s*import\b|\bimport\s*\(/m.test(source)) {
		problems.push(`${path} imports something: rules cannot import anything`);
		return undefined;
	}
	const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
	try {
		const loaded = await import(url);
		if (typeof loaded[name] !== 'function') {
			problems.push(`${path} does not export a function called ${name}`);
			return undefined;
		}
		return loaded[name];
	} catch (error) {
		problems.push(`${path}: ${error.message}`);
		return undefined;
	} finally {
		URL.revokeObjectURL(url);
	}
}

function text(files, path, problems) {
	try {
		return new TextDecoder('utf-8', { fatal: true }).decode(files.get(path));
	} catch {
		problems.push(`${path} is not valid UTF-8`);
		return undefined;
	}
}

function json(files, path, problems) {
	const source = text(files, path, problems);
	if (source === undefined) return undefined;
	try {
		return JSON.parse(source);
	} catch (error) {
		problems.push(`${path} is not valid JSON: ${error.message}`);
		return undefined;
	}
}

const result = document.getElementById('result');

async function show(bytesPromise, label) {
	result.hidden = false;
	result.dataset.status = 'checking';
	document.getElementById('verdict').textContent = `Checking ${label}…`;
	const problemList = document.getElementById('problems');
	const noteList = document.getElementById('notes');
	problemList.replaceChildren();
	noteList.replaceChildren();
	let outcome;
	try {
		outcome = await checkZip(new Uint8Array(await bytesPromise));
	} catch (error) {
		outcome = { problems: [`could not read ${label}: ${error.message}`], notes: [] };
	}
	const valid = outcome.problems.length === 0;
	result.dataset.status = valid ? 'valid' : 'invalid';
	document.getElementById('verdict').textContent = valid
		? `${label} is a valid tool: the app will install it.`
		: `${label} is not a valid tool yet: the app would refuse it.`;
	for (const [list, items] of [[problemList, outcome.problems], [noteList, outcome.notes]]) {
		for (const item of items) {
			const entry = document.createElement('li');
			entry.textContent = item;
			list.append(entry);
		}
	}
	console.log(JSON.stringify({ valid, ...outcome }));
}

const picker = document.getElementById('zip');
picker.addEventListener('change', () => {
	const [file] = picker.files;
	if (file) show(file.arrayBuffer(), file.name);
});
const drop = document.getElementById('drop');
drop.addEventListener('dragover', event => {
	event.preventDefault();
	drop.classList.add('over');
});
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', event => {
	event.preventDefault();
	drop.classList.remove('over');
	const [file] = event.dataTransfer.files;
	if (file) show(file.arrayBuffer(), file.name);
});

const url = new URLSearchParams(location.search).get('url');
if (url) {
	show(
		fetch(url).then(response => {
			if (!response.ok) throw new Error(`the server answered ${response.status}`);
			return response.arrayBuffer();
		}),
		url.split('/').pop() || url,
	);
}
