// Tries each operation type's validate.js on operations made up from its
// schema, in a worker so that one that never finishes can be stopped. Like in
// the app, validate.js gets no clock, network or timers here.
import { Validator } from './vendor/json-schema/index.js';
import { PayloadGenerator, findRefs, randomHex, seededRandom } from './generate.js';

const post = self.postMessage.bind(self);
const clone = structuredClone;
const MISSING_IN_APP = ['Date', 'Intl', 'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'setTimeout', 'setInterval', 'crypto', 'performance', 'indexedDB', 'caches', 'importScripts'];
const MAX_EXAMPLE = 200;

self.onmessage = async ({ data }) => {
	const findings = new Map();
	const report = (key, level, message) => {
		if (!findings.has(key)) findings.set(key, { level, message });
	};
	const topics = [];
	for (const topic of data.topics) {
		const opTypes = [];
		for (const op of topic.opTypes) {
			const validate = await load(op.validateSource);
			if (validate) {
				opTypes.push({ ...op, validator: new Validator(op.schema, '2020-12', false), validate, hasRefs: findRefs(op.schema).length > 0 });
			}
		}
		if (opTypes.length) topics.push({ topicType: topic.topicType, opTypes });
	}
	const usedRandom = takeAwayWhatTheAppLacks();
	const stats = {};
	for (const topic of topics) {
		stats[topic.topicType] = fuzzTopic(topic, seededRandom(data.seed), usedRandom, report);
	}
	post({ kind: 'done', findings: [...findings.values()], stats });
};

async function load(source) {
	const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
	try {
		const loaded = await import(url);
		return typeof loaded.validate === 'function' ? loaded.validate : undefined;
	} catch {
		return undefined;
	} finally {
		URL.revokeObjectURL(url);
	}
}

/** Leaves validate.js with what QuickJS gives it in the app, and returns a
 * function that says whether Math.random was used since it was last asked. */
function takeAwayWhatTheAppLacks() {
	for (const name of MISSING_IN_APP) {
		try {
			Object.defineProperty(self, name, {
				configurable: true,
				get() {
					throw new ReferenceError(`${name} is not defined`);
				},
			});
		} catch {
			// Not every browser lets each one go; the rest still mirror the app.
		}
	}
	const realRandom = Math.random;
	let used = false;
	Math.random = () => {
		used = true;
		return realRandom();
	};
	return () => {
		const was = used;
		used = false;
		return was;
	};
}

function fuzzTopic({ topicType, opTypes }, random, usedRandom, report) {
	const authors = [randomHex(random), randomHex(random), randomHex(random)];
	const accepted = new Map();
	const stats = Object.fromEntries(opTypes.map(op => [op.opType, { tried: 0, accepted: 0, unfit: 0 }]));
	const rounds = Math.min(800, 100 * opTypes.length);

	for (let round = 0; round < rounds; round++) {
		const rules = opTypes[Math.floor(random() * opTypes.length)];
		const where = `operation type ${rules.opType} of topic type ${topicType}`;
		let refs;
		const pickRef = (targets, path) => {
			const fitting = [...accepted.values()].filter(op => targets.includes(op.type));
			const other = [...accepted.values()].filter(op => !targets.includes(op.type));
			const roll = random();
			let ref;
			if (fitting.length && roll < 0.75) {
				ref = { kind: 'fits', op: fitting[Math.floor(random() * fitting.length)] };
			} else if (other.length && (roll < 0.875 || (!fitting.length && roll < 0.5))) {
				ref = { kind: 'wrong-type', op: other[Math.floor(random() * other.length)] };
			} else {
				ref = { kind: 'missing', op: { hash: randomHex(random) } };
			}
			refs.push({ ...ref, path, targets });
			return ref.op.hash;
		};
		let payload;
		let fits = false;
		for (let attempt = 0; attempt < 8 && !fits; attempt++) {
			refs = [];
			payload = new PayloadGenerator(random, rules.schema, pickRef).payload();
			fits = rules.validator.validate(payload).valid;
		}
		const stat = stats[rules.opType];
		if (!fits) {
			stat.unfit++;
			continue;
		}
		stat.tried++;
		const op = {
			hash: randomHex(random),
			author: authors[Math.floor(random() * authors.length)],
			timestamp: (round + 1) * 1000,
			type: rules.opType,
			payload,
		};
		const example = describe(op, refs);
		post({ kind: 'running', where, example });

		usedRandom();
		const first = run(rules.validate, op, accepted);
		const second = run(rules.validate, op, accepted);
		if (usedRandom()) {
			report(`${where}/random`, 'problem', `${where}: validate.js uses Math.random, so two devices can disagree about the same operation`);
		}
		if (first.answer !== second.answer) {
			report(
				`${where}/differs`,
				'problem',
				`${where}: validate.js gave two answers for the same operation (${first.answer}, then ${second.answer}), such as ${example}: every device must reach the same one`,
			);
		}
		if (first.threw) {
			const lacking = MISSING_IN_APP.find(name => new RegExp(`\\b${name}\\b`).test(first.threw));
			if (lacking) {
				report(
					`${where}/lacks/${lacking}`,
					'problem',
					`${where}: validate.js uses ${lacking}, which it does not have in the app (it threw "${first.threw}"), so it refuses such operations`,
				);
			} else if (refs.every(ref => ref.kind === 'fits')) {
				report(
					`${where}/threw`,
					'note',
					`${where}: validate.js threw "${first.threw}" on ${example}, which refuses it; if that is meant, return false instead`,
				);
			}
			continue;
		}
		if (typeof first.verdict !== 'boolean') {
			report(
				`${where}/not-boolean`,
				'note',
				`${where}: validate.js returned ${JSON.stringify(first.verdict) ?? 'nothing'} for ${example}, which refuses it: only exactly true accepts`,
			);
		}
		if (first.verdict !== true) continue;

		stat.accepted++;
		accepted.set(op.hash, op);
		for (const ref of refs) {
			// One finding per field, whichever item of a list it was.
			const shape = ref.path.replace(/\/\d+(?=\/|$)/g, '/*');
			const field = ref.path === '/' ? 'payload' : `payload${ref.path.replaceAll('/', '.')}`;
			if (ref.kind === 'missing') {
				report(
					`${where}/missing${shape}`,
					'problem',
					`${where}: validate.js accepted one whose ${field} refers to an operation that does not exist or that its author had not seen, such as ${example}: refuse it when ctx.get(${field}) is null`,
				);
			} else if (ref.kind === 'wrong-type') {
				report(
					`${where}/wrong-type${shape}`,
					'problem',
					`${where}: validate.js accepted one whose ${field} refers to an operation of type ${ref.op.type}, but its schema says it refers to ${ref.targets.join(' or ')}, such as ${example}: check the type of what ctx.get(${field}) returns`,
				);
			}
		}
	}

	for (const rules of opTypes) {
		const where = `operation type ${rules.opType} of topic type ${topicType}`;
		const stat = stats[rules.opType];
		if (stat.tried === 0) {
			report(
				`${where}/unfit`,
				'note',
				`${where}: could not make up a payload that fits its schema.json, so its validate.js was not tried; give the schema "examples"`,
			);
		} else if (stat.accepted === 0) {
			const hint = rules.hasRefs
				? 'give its schema.json an "examples" entry that does'
				: 'give its schema.json an "examples" entry that does, and if it refers to other operations, mark where with "refersTo"';
			report(
				`${where}/never`,
				'note',
				`${where}: validate.js refused all ${stat.tried} made-up operations that fit its schema; if some should pass, ${hint}`,
			);
		}
	}
	return stats;
}

/** Calls validate.js as the app does, with a fresh copy of everything. */
function run(validate, op, accepted) {
	const ctx = {
		get: hash => (accepted.has(hash) ? clone(accepted.get(hash)) : null),
		getLog: (hash, n) => {
			const newest = accepted.get(hash);
			if (!newest) return [];
			return [...accepted.values()]
				.filter(other => other.author === newest.author && other.timestamp <= newest.timestamp)
				.slice(-n)
				.map(other => clone(other));
		},
	};
	try {
		const verdict = validate(clone(op), ctx);
		return { verdict, answer: verdict === true ? 'accepted' : 'refused' };
	} catch (error) {
		return { threw: String(error?.message ?? error), answer: 'refused' };
	}
}

/** The operation in a line, with what each reference points at. */
function describe(op, refs) {
	// Hashes are long and say nothing here: their start is enough.
	let text = JSON.stringify(op.payload).replace(/"([0-9a-f]{8})[0-9a-f]{56}"/g, '"$1…"');
	if (text.length > MAX_EXAMPLE) text = `${text.slice(0, MAX_EXAMPLE)}…`;
	const pointing = refs.map(ref => {
		const field = ref.path === '/' ? 'payload' : ref.path.slice(1).replaceAll('/', '.');
		if (ref.kind === 'missing') return `${field} → nothing`;
		return `${field} → ${ref.op.type}`;
	});
	return pointing.length ? `${text} (${pointing.join(', ')})` : text;
}
