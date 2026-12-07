// The same checks the app makes before installing a tool (crates/tool and
// src-tauri/src/tools.rs in einesdebutxaca), so a tool that passes here
// installs there. Keep the two in step.
import { unzipSync } from './vendor/fflate/fflate.js';
import { Validator } from './vendor/json-schema/index.js';
import { findRefs } from './generate.js';

const MAX_ZIP_BYTES = 16 * 1024 * 1024;
const GROUP_OP_TYPES = ['create-group', 'add-member', 'remove-member', 'promote', 'demote'];
const USABLE_NAME = /^[a-z0-9-]+$/;
const CHECKS_FILE = 'checks.json';
// How long validate.js may go without finishing one made-up operation.
const FUZZ_STALL_MS = 3000;
const FUZZ_START_MS = 15000;

/** Checks a tool's zip: `problems` are what the app would refuse, or a
 * checks.json step that went another way; `notes` are worth fixing but stop
 * nothing. */
export async function checkZip(bytes, { seed = 1 } = {}) {
	const problems = [];
	const notes = [];
	if (bytes.length > MAX_ZIP_BYTES) {
		problems.push(`the file is ${(bytes.length / 2 ** 20).toFixed(1)} MB; the app takes up to 16 MB`);
		return { problems, notes };
	}
	let entries;
	try {
		entries = unzipSync(bytes);
	} catch (error) {
		problems.push(`this is not a .tool file the app can open (it must be a zip): ${error.message}`);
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
				? `manifest.json must be at the file's root, but it is at ${nested}: zip the folder's contents, not the folder`
				: 'manifest.json is missing',
		);
		return { problems, notes };
	}
	for (const leftover of ['preview/', '.git/', 'node_modules/']) {
		if ([...files.keys()].some(path => path.startsWith(leftover))) {
			notes.push(`the file contains ${leftover}, which the tool does not need`);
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

	const rules = new Map();
	const found = topicTypes(files, problems);
	for (const [topicType, topic] of found) {
		const config = topic.config ? json(files, topic.config, problems) : undefined;
		if (!topic.config) {
			problems.push(`topics/${topicType}/topic.json is missing`);
		} else if (config && typeof config.private !== 'boolean') {
			problems.push(`topics/${topicType}/topic.json needs "private": true or false`);
		}
		const isPrivate = config?.private === true;
		for (const path of topic.ephemeral.values()) {
			const schema = json(files, path, problems);
			if (schema === undefined) continue;
			try {
				new Validator(schema, '2020-12', false).validate({});
			} catch (error) {
				problems.push(`${path}: ${error.message}`);
			}
		}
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
				const opRules = await checkRules(files, folder, problems);
				if (opRules) rules.set(`${topicType}/${opType}`, opRules);
			}
			if (op.notify) await loadFunction(files, op.notify, 'notify', problems);
		}
	}
	const brokenRefs = checkRefs(found, rules, problems);
	if (files.has(CHECKS_FILE)) playChecks(files, rules, problems);
	const fuzzable = new Map([...rules].filter(([key]) => !brokenRefs.has(key)));
	const fuzzed = await fuzz(fuzzable, seed, problems, notes);
	return { problems, notes, fuzzed };
}

/** Each `"refersTo"` in a schema must name operation types of the same topic
 * type, as those are the only ones ctx.get can return. Returns the operation
 * types whose schema gets this wrong. */
function checkRefs(found, rules, problems) {
	const broken = new Set();
	for (const [key, { schema }] of rules) {
		const [topicType, opType] = key.split('/');
		const opTypes = found.get(topicType).opTypes;
		for (const { path, targets } of findRefs(schema)) {
			const where = `topics/${topicType}/ops/${opType}/schema.json at ${path}`;
			if (!targets || targets.length === 0) {
				problems.push(`${where}: "refersTo" must be the name of an operation type, or a list of them`);
				broken.add(key);
				continue;
			}
			for (const target of targets) {
				if (!opTypes.has(target)) {
					problems.push(`${where} refers to ${target}, but topic type ${topicType} has no operation type called that`);
					broken.add(key);
				}
			}
		}
	}
	return broken;
}

/** Tries every validate.js on operations made up from its schema (see
 * fuzz-worker.js), and reports what no rule should do. */
function fuzz(rules, seed, problems, notes) {
	const topics = new Map();
	for (const [key, { schema, source }] of rules) {
		const [topicType, opType] = key.split('/');
		if (!topics.has(topicType)) topics.set(topicType, { topicType, opTypes: [] });
		topics.get(topicType).opTypes.push({ opType, schema, validateSource: source });
	}
	if (topics.size === 0 || typeof Worker === 'undefined') return Promise.resolve(undefined);
	return new Promise(resolve => {
		const worker = new Worker(new URL('./fuzz-worker.js', import.meta.url), { type: 'module' });
		let running;
		let timer;
		const stop = () => {
			clearTimeout(timer);
			worker.terminate();
		};
		const watch = ms => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				stop();
				problems.push(
					running
						? `${running.where}: validate.js did not finish within ${FUZZ_STALL_MS / 1000} s on ${running.example}; the app stops it and refuses the operation. Look for a loop that never ends`
						: 'the made-up operations could not be tried: the page took too long to start them',
				);
				resolve(undefined);
			}, ms);
		};
		worker.onmessage = ({ data }) => {
			if (data.kind === 'running') {
				running = data;
				watch(FUZZ_STALL_MS);
				return;
			}
			stop();
			for (const { level, message } of data.findings) (level === 'problem' ? problems : notes).push(message);
			resolve(data.stats);
		};
		worker.onerror = event => {
			stop();
			notes.push(`the made-up operations could not be tried: ${event.message ?? 'the worker failed'}`);
			resolve(undefined);
		};
		watch(FUZZ_START_MS);
		worker.postMessage({ topics: [...topics.values()], seed });
	});
}

function topicTypes(files, problems) {
	const found = new Map();
	for (const path of files.keys()) {
		if (!path.startsWith('topics/')) continue;
		const [topicType, ...inside] = path.slice('topics/'.length).split('/');
		if (!usableName(topicType, problems)) continue;
		if (!found.has(topicType)) {
			found.set(topicType, { config: undefined, opTypes: new Map(), ephemeral: new Map() });
		}
		const topic = found.get(topicType);
		if (inside.length === 1 && inside[0] === 'topic.json') {
			topic.config = path;
			continue;
		}
		if (inside[0] === 'ephemeral') {
			const [, messageType, file, ...rest] = inside;
			if (!messageType || file !== 'schema.json' || rest.length > 0) {
				problems.push(`${path} is not a file a tool can contain under topics/`);
				continue;
			}
			if (usableName(messageType, problems)) topic.ephemeral.set(messageType, path);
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

/** The schema and validate function of an operation type, or nothing if
 * either is broken. */
async function checkRules(files, folder, problems) {
	const schema = json(files, `${folder}/schema.json`, problems);
	if (schema === undefined) return undefined;
	let validator;
	try {
		validator = new Validator(schema, '2020-12', false);
		validator.validate({});
	} catch (error) {
		problems.push(`${folder}/schema.json: ${error.message}`);
		return undefined;
	}
	for (const [index, payload] of (Array.isArray(schema.examples) ? schema.examples : []).entries()) {
		const checked = validator.validate(payload);
		if (!checked.valid) {
			problems.push(`${folder}/schema.json's example ${index + 1} does not match the schema: ${reasons(checked)}`);
		}
	}
	const validate = await loadFunction(files, `${folder}/validate.js`, 'validate', problems);
	return validate && { validator, validate, schema, source: text(files, `${folder}/validate.js`, []) };
}

function reasons(checked) {
	return checked.errors.map(error => error.error).join('; ');
}

/** Plays checks.json: for each topic type, operations written one after the
 * other, each depending on everything accepted before it, as the app would
 * see them. Each must be accepted, or refused if it says so. */
function playChecks(files, rules, problems) {
	const checks = json(files, CHECKS_FILE, problems);
	if (checks === undefined) return;
	if (typeof checks !== 'object' || Array.isArray(checks) || checks === null) {
		problems.push(`${CHECKS_FILE} must be an object with a list of steps for each topic type`);
		return;
	}
	for (const [topicType, steps] of Object.entries(checks)) {
		if (!Array.isArray(steps)) {
			problems.push(`${CHECKS_FILE}: ${topicType} must be a list of steps`);
			continue;
		}
		const accepted = new Map();
		const named = new Set();
		for (const [index, step] of steps.entries()) {
			const author = step.author ?? 'someone';
			const where = `${CHECKS_FILE}, ${topicType} step ${index + 1} (${step.type} by ${author})`;
			const opRules = rules.get(`${topicType}/${step.type}`);
			if (!opRules) {
				problems.push(`${where}: topic type ${topicType} has no operation type ${step.type} with working rules`);
				continue;
			}
			if (step.refs !== undefined) {
				problems.push(`${where}: steps no longer take refs: put the name of the step it is about in the payload`);
				continue;
			}
			if (step.name !== undefined && named.has(step.name)) {
				problems.push(`${where}: another step is already called ${step.name}`);
				continue;
			}
			if (step.name !== undefined) named.add(step.name);
			// A step's name is its hash, so later payloads refer to it by name.
			const hash = step.name ?? `step-${index + 1}`;
			const op = {
				hash,
				author,
				timestamp: (index + 1) * 1000,
				type: step.type,
				payload: step.payload,
			};
			const refusal = refusalOf(opRules, op, accepted);
			const expectRefused = step.refused === true;
			if (refusal && !expectRefused) problems.push(`${where} should be accepted, but ${refusal}`);
			if (!refusal && expectRefused) problems.push(`${where} should be refused, but the rules accept it`);
			if (refusal) continue;
			accepted.set(hash, op);
		}
	}
}

/** Why the rules refuse `op`, or nothing if they accept it. */
function refusalOf({ validator, validate }, op, accepted) {
	const checked = validator.validate(op.payload);
	if (!checked.valid) return `the payload does not match the schema: ${reasons(checked)}`;
	const ctx = {
		get: hash => accepted.get(hash) ?? null,
		getLog: (hash, n) => {
			const newest = accepted.get(hash);
			if (!newest) return [];
			return [...accepted.values()]
				.filter(other => other.author === newest.author && other.timestamp <= newest.timestamp)
				.slice(-n);
		},
	};
	try {
		const verdict = validate(structuredClone(op), ctx);
		return verdict === true ? undefined : `validate.js returned ${JSON.stringify(verdict)}`;
	} catch (error) {
		return `validate.js threw: ${error.message}`;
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
		outcome = await checkZip(new Uint8Array(await bytesPromise), { seed });
	} catch (error) {
		outcome = { problems: [`could not read ${label}: ${error.message}`], notes: [] };
	}
	const valid = outcome.problems.length === 0;
	result.dataset.status = valid ? 'valid' : 'invalid';
	document.getElementById('verdict').textContent = valid
		? `${label} is a valid tool: the app will install it.`
		: `${label} is not ready yet: fix what is listed below.`;
	document.getElementById('tried').textContent = triedSummary(outcome.fuzzed);
	for (const [list, items] of [[problemList, outcome.problems], [noteList, outcome.notes]]) {
		for (const item of items) {
			const entry = document.createElement('li');
			entry.textContent = item;
			list.append(entry);
		}
	}
	console.log(JSON.stringify({ valid, ...outcome }));
}

function triedSummary(fuzzed) {
	if (!fuzzed) return '';
	const parts = [];
	let total = 0;
	for (const [topicType, opTypes] of Object.entries(fuzzed)) {
		for (const [opType, { tried, accepted }] of Object.entries(opTypes)) {
			total += tried;
			parts.push(`${topicType}/${opType} ${accepted} of ${tried}`);
		}
	}
	return `Also tried ${total} made-up operations on the rules; accepted: ${parts.join(', ')}.`;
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

const params = new URLSearchParams(location.search);
const seed = Number.parseInt(params.get('seed') ?? '1', 10) || 1;
const url = params.get('url');
if (url) {
	show(
		fetch(url).then(response => {
			if (!response.ok) throw new Error(`the server answered ${response.status}`);
			return response.arrayBuffer();
		}),
		url.split('/').pop() || url,
	);
}
