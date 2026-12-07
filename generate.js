// Makes up payloads from an operation type's JSON Schema, to try validate.js
// on more than what checks.json lists. A string marked `"refersTo"` with
// operation type names holds the hash of an earlier operation of one of those
// types in the same topic; the generator asks `pickRef` for it.

/** A seeded random number generator (mulberry32), so a run can be repeated. */
export function seededRandom(seed) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** A made-up 64-character hex hash or author id. */
export function randomHex(random) {
	let hex = '';
	for (let i = 0; i < 8; i++) {
		hex += Math.floor(random() * 2 ** 32).toString(16).padStart(8, '0');
	}
	return hex;
}

/** The operation types a schema's `refersTo` names, as a list. */
export function refTargets(schema) {
	const targets = schema?.refersTo;
	if (typeof targets === 'string') return [targets];
	if (Array.isArray(targets) && targets.every(target => typeof target === 'string')) return targets;
	return undefined;
}

/** Every `refersTo` in `schema`, with where it is, for checking that the
 * operation types it names exist. Malformed ones are listed as such. */
export function findRefs(schema, path = '') {
	const found = [];
	const walk = (node, at) => {
		if (Array.isArray(node)) {
			node.forEach((child, index) => walk(child, `${at}/${index}`));
			return;
		}
		if (!node || typeof node !== 'object') return;
		if ('refersTo' in node) found.push({ path: at || '/', targets: refTargets(node) });
		for (const [key, child] of Object.entries(node)) {
			if (key !== 'refersTo' && key !== 'examples' && key !== 'const' && key !== 'enum' && key !== 'default') {
				walk(child, `${at}/${key}`);
			}
		}
	};
	walk(schema, path);
	return found;
}

// Kept before the fuzz worker takes Date away from validate.js.
const RealDate = Date;
const STRINGS = ['', 'a', 'pomes', '  ', ' x ', 'Dijous', '0', '-1', 'true', 'null', '<b>hola</b>', 'Ñandú 🍎', "l'àvia", 'x'.repeat(300)];
const NUMBERS = [0, 1, -1, 2, 3, 0.5, -0.5, 7, 10, 100, 1e9, -1e9, Number.MAX_SAFE_INTEGER];
const MAX_DEPTH = 8;

export class PayloadGenerator {
	/** `pickRef(targets, path)` returns the hash to put where a schema has
	 * `refersTo`. */
	constructor(random, rootSchema, pickRef) {
		this.random = random;
		this.root = rootSchema;
		this.pickRef = pickRef;
		this.refFree = new WeakMap();
	}

	payload() {
		return this.value(this.root, '', 0);
	}

	chance(p) {
		return this.random() < p;
	}

	pick(list) {
		return list[Math.floor(this.random() * list.length)];
	}

	int(min, max) {
		return min + Math.floor(this.random() * (max - min + 1));
	}

	/** Whether nothing under `schema` refers to other operations, so one of
	 * its examples can be used as it is. */
	hasNoRefs(schema) {
		if (!schema || typeof schema !== 'object') return true;
		if (!this.refFree.has(schema)) this.refFree.set(schema, findRefs(schema).length === 0);
		return this.refFree.get(schema);
	}

	resolve(schema, depth) {
		let resolved = schema;
		for (let hops = 0; resolved && typeof resolved === 'object' && typeof resolved.$ref === 'string' && hops < 16; hops++) {
			const { $ref, ...rest } = resolved;
			const target = this.pointer($ref);
			if (target === undefined) break;
			resolved = typeof target === 'object' ? { ...target, ...rest } : target;
		}
		if (resolved && typeof resolved === 'object' && Array.isArray(resolved.allOf) && depth < MAX_DEPTH) {
			const { allOf, ...rest } = resolved;
			resolved = allOf.reduce((merged, part) => merge(merged, this.resolve(part, depth + 1)), rest);
		}
		if (resolved && typeof resolved === 'object') {
			const branches = resolved.oneOf ?? resolved.anyOf;
			if (Array.isArray(branches) && branches.length > 0) {
				const { oneOf, anyOf, ...rest } = resolved;
				resolved = merge(rest, this.resolve(this.pick(branches), depth + 1));
			}
		}
		return resolved;
	}

	pointer(ref) {
		if (!ref.startsWith('#')) return undefined;
		let node = this.root;
		for (const part of ref.slice(1).split('/').filter(Boolean)) {
			const key = decodeURIComponent(part).replaceAll('~1', '/').replaceAll('~0', '~');
			if (!node || typeof node !== 'object' || !(key in node)) return undefined;
			node = node[key];
		}
		return node;
	}

	value(rawSchema, path, depth) {
		if (rawSchema === true || rawSchema === undefined) return this.anything();
		const schema = this.resolve(rawSchema, depth);
		if (!schema || typeof schema !== 'object') return this.anything();

		const targets = refTargets(schema);
		if (targets) return this.pickRef(targets, path || '/');
		if ('const' in schema) return structuredClone(schema.const);
		if (Array.isArray(schema.enum) && schema.enum.length > 0) return structuredClone(this.pick(schema.enum));
		if (Array.isArray(schema.examples) && schema.examples.length > 0 && this.hasNoRefs(schema) && this.chance(0.3)) {
			return structuredClone(this.pick(schema.examples));
		}

		let type = schema.type;
		if (Array.isArray(type)) type = this.pick(type);
		if (type === undefined) {
			if (schema.properties || schema.required) type = 'object';
			else if (schema.items || schema.prefixItems) type = 'array';
			else if ('minLength' in schema || 'maxLength' in schema || 'pattern' in schema || 'format' in schema) type = 'string';
			else if ('minimum' in schema || 'maximum' in schema || 'multipleOf' in schema) type = 'number';
			else return this.anything();
		}
		switch (type) {
			case 'object':
				return this.object(schema, path, depth);
			case 'array':
				return this.array(schema, path, depth);
			case 'string':
				return this.string(schema);
			case 'integer':
				return this.number(schema, true);
			case 'number':
				return this.number(schema, false);
			case 'boolean':
				return this.chance(0.5);
			case 'null':
				return null;
			default:
				return this.anything();
		}
	}

	anything() {
		return this.pick([null, true, false, 0, 1, -1, '', 'a', [], {}]);
	}

	object(schema, path, depth) {
		const result = {};
		const required = new Set(Array.isArray(schema.required) ? schema.required : []);
		const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
		for (const [key, child] of Object.entries(properties)) {
			if (required.has(key) || (depth < MAX_DEPTH && this.chance(0.6))) {
				result[key] = this.value(child, `${path}/${key}`, depth + 1);
			}
		}
		for (const key of required) {
			if (!(key in result)) result[key] = this.value(schema.additionalProperties, `${path}/${key}`, depth + 1);
		}
		const extra = schema.additionalProperties;
		if (extra !== false && extra !== undefined && depth < MAX_DEPTH && this.chance(0.2)) {
			const key = this.pick(['x', 'extra', 'nom']);
			if (!(key in result)) result[key] = this.value(extra, `${path}/${key}`, depth + 1);
		}
		return result;
	}

	array(schema, path, depth) {
		const prefix = Array.isArray(schema.prefixItems) ? schema.prefixItems : [];
		const min = Math.max(Number.isInteger(schema.minItems) ? schema.minItems : 0, 0);
		const cap = Number.isInteger(schema.maxItems) ? schema.maxItems : Infinity;
		const max = depth >= MAX_DEPTH ? min : Math.min(cap, Math.max(min, prefix.length) + 4);
		const length = this.int(min, Math.max(min, max));
		const result = [];
		for (let index = 0; index < length; index++) {
			const child = index < prefix.length ? prefix[index] : schema.items ?? true;
			if (child === false) break;
			let item = this.value(child, `${path}/${index}`, depth + 1);
			if (schema.uniqueItems) {
				for (let tries = 0; tries < 5 && result.some(other => same(other, item)); tries++) {
					item = this.value(child, `${path}/${index}`, depth + 1);
				}
			}
			result.push(item);
		}
		return result;
	}

	string(schema) {
		let text;
		switch (schema.format) {
			case 'date-time':
				text = new RealDate(RealDate.UTC(2026, this.int(0, 11), this.int(1, 28), this.int(0, 23))).toISOString();
				break;
			case 'date':
				text = `2026-${String(this.int(1, 12)).padStart(2, '0')}-${String(this.int(1, 28)).padStart(2, '0')}`;
				break;
			case 'email':
				text = this.pick(['marta@exemple.cat', 'a@b.c']);
				break;
			case 'uri':
			case 'url':
				text = this.pick(['https://einesdebutxaca.cat', 'https://exemple.cat/a?b=1']);
				break;
			case 'uuid':
				text = randomHex(this.random).slice(0, 32).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/, '$1-$2-$3-$4-$5');
				break;
			default:
				text = this.chance(0.15) ? randomHex(this.random) : this.pick(STRINGS);
		}
		const characters = Array.from(text);
		const min = Number.isInteger(schema.minLength) ? schema.minLength : 0;
		const max = Number.isInteger(schema.maxLength) ? schema.maxLength : Infinity;
		while (characters.length < min) characters.push('a');
		if (characters.length > max) characters.length = max;
		return characters.join('');
	}

	number(schema, integer) {
		const low = [schema.minimum, schema.exclusiveMinimum].filter(Number.isFinite);
		const high = [schema.maximum, schema.exclusiveMaximum].filter(Number.isFinite);
		const min = low.length ? Math.max(...low) : -1e9;
		const max = high.length ? Math.min(...high) : 1e9;
		const candidates = [...NUMBERS, min, max, min + 1, max - 1];
		let value = this.chance(0.6) ? this.pick(candidates) : min + this.random() * (max - min);
		if (integer || Number.isInteger(schema.multipleOf)) value = Math.round(value);
		if (Number.isFinite(schema.multipleOf) && schema.multipleOf > 0) {
			value = Math.round(value / schema.multipleOf) * schema.multipleOf;
		}
		return Math.min(Math.max(value, min), max);
	}
}

function merge(base, extra) {
	if (!extra || typeof extra !== 'object') return base;
	const merged = { ...base, ...extra };
	if (base.properties || extra.properties) merged.properties = { ...base.properties, ...extra.properties };
	if (base.required || extra.required) merged.required = [...(base.required ?? []), ...(extra.required ?? [])];
	return merged;
}

function same(a, b) {
	return JSON.stringify(a) === JSON.stringify(b);
}
