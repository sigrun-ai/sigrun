/**
 * Defaults and invalid-stored-value repair for schema-checked settings.
 * `@earendil-works/pi-schema` is the authority on validity; this module only
 * applies declared defaults and performs the smallest local repair named by
 * the settings contract. It never writes the stored file.
 *
 * pi-schema reports `{ path, keyword, message }` and nothing about WHERE in
 * the schema the failure came from, while the repair needs the failing
 * SCHEMA node to read its `default` ("replace with the declared default" vs
 * "remove the key"). {@link schemaPathOf} re-derives that node by walking the
 * instance pointer against the schema, including into the union branch the
 * value belongs to.
 */

import { compile } from "@earendil-works/pi-schema";
import type { ValidationError } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import type { JsonValue } from "@sigrun/shared/blocks";
import {
	deref,
	isRecord,
	propertiesOf,
	unionBranches,
	type JsonSchema,
} from "./keywords.js";

/**
 * One schema failure, in the shape this module's repair loop reads
 * (`instancePath`/`schemaPath`), so the repair below and its callers keep one
 * vocabulary across the migration.
 *
 * `schemaPath` is re-derived ({@link schemaPathOf}), not reported: pi-schema's
 * error carries only the instance `path`. A failure that no schema node can be
 * blamed for (a union summary) gets `""`, which `schemaAt` reads as "unknown"
 * and the repair falls back to the enclosing schema — the same outcome as
 * before, where such an error's `schemaPath` named the union itself.
 */
export interface SchemaError {
	readonly instancePath: string;
	readonly schemaPath: string;
	readonly keyword: string;
	readonly message: string;
}

/** Compile once per schema object: settings schemas are long-lived. */
const validators = new WeakMap<object, ReturnType<typeof compile>>();

function validatorFor(schema: JsonSchema): ReturnType<typeof compile> {
	const cached = validators.get(schema);
	if (cached !== undefined) return cached;
	// A dangling $ref rejects only values at its place instead of making every
	// stored-settings read fail (the same policy pi-ai applies to tool schemas).
	const compiled = compile(schema, { formats, unresolvedRefs: "reject" });
	validators.set(schema, compiled);
	return compiled;
}

/**
 * The validity check and failure list the repair loop reads: whether the
 * value is valid, and every failure with a re-derived `schemaPath`.
 *
 * TypeBox reported a union failure as an `anyOf`/`oneOf` SUMMARY error
 * alongside its branch errors, and the repair filter drops exactly those
 * summaries (they name the union, never a repairable leaf). pi-schema reports
 * a union failure as whichever single error it found, so a union whose
 * branches ALL failed surfaces as that one error and must be dropped too —
 * else the repair would act on an error whose `path` may sit outside the
 * failing branch. {@link unionFailureAt} detects that case.
 */
function schemaErrors(schema: JsonSchema, value: unknown): readonly SchemaError[] {
	const reported = validatorFor(schema).errors(value);
	const out: SchemaError[] = [];
	for (const error of reported) {
		const unionKeyword = unionFailureAt(schema, value, error);
		// pi-schema reports a `required` failure AT THE MISSING PROPERTY
		// (`/entries/1/port`); TypeBox reported it at the OWNING OBJECT
		// (`/entries/1`) with the property names in `params`. The repair acts
		// on the error's path (remove-with-default, else drop the parent), so a
		// property-level path would delete one key at a time forever instead of
		// dropping the entry. Blame the object, as TypeBox did.
		const instancePath =
			error.keyword === "required" ? parentPointer(error.path) : error.path;
		out.push({
			instancePath,
			// No node blames itself for this failure (a union summary): "" is
			// the "unknown node" sentinel the repair already handles.
			schemaPath: schemaPathOf(schema, value, instancePath) ?? "",
			keyword: unionKeyword ?? error.keyword,
			message: error.message,
		});
	}
	return out;
}

/** The JSON pointer of `pointer`'s parent ("" when it is a direct child of the root). */
function parentPointer(pointer: string): string {
	const segments = pathSegments(pointer);
	if (segments.length === 0) return "";
	return `/${segments.slice(0, -1).map(pointerEscapeJs).join("/")}`;
}

/** Whether `schema` is satisfied by `value` (the branch-selection predicate). */
function valid(schema: JsonSchema, value: unknown): boolean {
	return validatorFor(schema).check(value);
}

/**
 * The union keyword to report for a failure pi-schema collapsed, or
 * `undefined` when the error is an ordinary leaf failure.
 *
 * pi-schema reports one error where TypeBox reported a union summary plus
 * branch errors, so the repair's "never act on a union summary" rule has to
 * be reconstructed: an error is a union failure when the schema at its
 * position is a union and NO branch accepts the value there.
 */
function unionFailureAt(
	root: JsonSchema,
	value: unknown,
	error: ValidationError,
): "oneOf" | "anyOf" | undefined {
	const node = schemaPathOf(root, value, error.path);
	if (node === undefined) return undefined;
	const parent = parentSchemaOf(root, value, error.path) ?? root;
	for (const keyword of ["oneOf", "anyOf"] as const) {
		const branches = parent[keyword];
		if (!Array.isArray(branches) || branches.length === 0) continue;
		const here = atPath(value, error.path);
		const accepted = branches.some(
			(branch) => isRecord(branch) && valid(deref(root, branch as JsonSchema), here),
		);
		if (!accepted) return keyword;
	}
	return undefined;
}

/**
 * The schema node that governs `pointer`, walking the instance path against
 * the schema and following the union branch the value belongs to.
 *
 * This is the node pi-schema's error does NOT report. Returns
 * `undefined` when no node can be blamed, which the repair treats like the
 * missing `schemaPath` it already handled.
 */
function schemaPathOf(
	root: JsonSchema,
	value: unknown,
	pointer: string,
): string | undefined {
	let node = root;
	let trail = "#";
	for (const segment of pathSegments(pointer)) {
		const resolved = deref(root, node);
		const alternatives = unionBranches(resolved);
		if (alternatives !== undefined) {
			// Descend into the branch the value belongs to; the branch index is
			// part of the schema path, so a repair reads THAT branch's default.
			const here = atPath(value, pointer);
			const index = alternatives.findIndex(
				(branch) => isRecord(branch) && valid(deref(root, branch as JsonSchema), here),
			);
			const picked = index === -1 ? undefined : alternatives[index];
			if (!isRecord(picked)) return undefined;
			const keyword = resolved.oneOf !== undefined ? "oneOf" : "anyOf";
			trail += `/${keyword}/${index}`;
			node = picked as JsonSchema;
			continue;
		}
		if (resolved.type === "object") {
			const property = propertiesOf(root, resolved).find(([name]) => name === segment)?.[1];
			if (property !== undefined) {
				node = property;
				trail += `/properties/${pointerEscapeJs(segment)}`;
				continue;
			}
			if (isRecord(resolved.additionalProperties)) {
				node = resolved.additionalProperties;
				trail += "/additionalProperties";
				continue;
			}
			return undefined;
		}
		if (resolved.type === "array" && isRecord(resolved.items)) {
			node = resolved.items;
			trail += "/items";
			continue;
		}
		return undefined;
	}
	return trail;
}

/** The schema node governing `pointer`'s PARENT (for union detection at the leaf). */
function parentSchemaOf(
	root: JsonSchema,
	value: unknown,
	pointer: string,
): JsonSchema | undefined {
	const segments = pathSegments(pointer);
	if (segments.length === 0) return root;
	const parentPointer = `/${segments.slice(0, -1).map(pointerEscapeJs).join("/")}`;
	const trail = schemaPathOf(root, value, parentPointer);
	return trail === undefined ? undefined : schemaAt(root, trail);
}

/** JSON-pointer escape of one segment (`~` → `~0`, `/` → `~1`). */
function pointerEscapeJs(segment: string): string {
	return segment.replace(/~/g, "~0").replace(/\//g, "~1");
}

export interface SettingsRepair {
	readonly path: string;
	readonly action: "replaced" | "removed" | "dropped";
	readonly message: string;
}

export interface CheckedSettings {
	readonly value: Record<string, unknown>;
	readonly repairs: readonly SettingsRepair[];
}

function cloneDefault(schema: JsonSchema): JsonValue | undefined {
	return structuredClone(schema.default) as JsonValue | undefined;
}

function pathSegments(pointer: string): string[] {
	return pointer === ""
		? []
		: pointer.slice(1).split("/").map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function atPath(value: unknown, pointer: string): JsonValue | undefined {
	let current = value;
	for (const segment of pathSegments(pointer)) {
		if (Array.isArray(current)) current = current[Number(segment)];
		else if (isRecord(current)) current = current[segment];
		else return undefined;
	}
	return current as JsonValue | undefined;
}

function schemaAt(root: JsonSchema, schemaPath: string): JsonSchema | undefined {
	if (schemaPath === "#") return root;
	if (!schemaPath.startsWith("#/")) return undefined;
	let current: unknown = root;
	for (const raw of schemaPath.slice(2).split("/")) {
		const segment = raw.replace(/~1/g, "/").replace(/~0/g, "~");
		if (!isRecord(current)) return undefined;
		current = current[segment];
	}
	return isRecord(current) ? deref(root, current) : undefined;
}

function branches(root: JsonSchema, schema: JsonSchema): JsonSchema[] | undefined {
	return unionBranches(schema)?.flatMap((branch) =>
		isRecord(branch) ? [deref(root, branch)] : [],
	);
}

/** Recursively fill absent values from defaults, including the selected variant. */
function fill(
	root: JsonSchema,
	schema: JsonSchema,
	value: Record<string, unknown> | JsonValue | undefined,
): Record<string, unknown> | JsonValue | undefined {
	const actual = deref(root, schema);
	if (actual.writeOnly === true && (value === undefined || value === "")) return value ?? "";
	if (value === undefined && actual.default !== undefined) return cloneDefault(actual);
	const alternatives = branches(root, actual);
	if (alternatives !== undefined && value !== undefined) {
		const matching = alternatives.find((branch) => valid(branch, value));
		if (matching !== undefined) return fill(root, matching, value);
		let candidate: Record<string, unknown> | JsonValue = value;
		for (const branch of alternatives) candidate = fill(root, branch, candidate) ?? null;
		return candidate;
	}
	if (actual.type === "object" && (isRecord(value) || value === undefined)) {
		const result: Record<string, unknown> = { ...(value ?? {}) };
		if (isRecord(actual.additionalProperties)) {
			for (const [name, child] of Object.entries(result)) {
				result[name] = fill(root, actual.additionalProperties, child as JsonValue);
			}
		}
		for (const [name, child] of propertiesOf(root, actual)) {
			const next = fill(root, child, result[name] as JsonValue | undefined);
			if (next !== undefined) result[name] = next;
		}
		if (!isRecord(value) && Object.keys(result).length === 0) return undefined;
		return result as Record<string, JsonValue>;
	}
	if (actual.type === "array" && Array.isArray(value) && isRecord(actual.items)) {
		return value.map((entry) => fill(root, actual.items as JsonSchema, entry) ?? null) as JsonValue[];
	}
	return value;
}

/** Apply schema defaults without changing the input value. */
export function applyDefaults(
	schema: JsonSchema,
	value: Record<string, unknown>,
): Record<string, unknown> {
	return fill(schema, schema, structuredClone(value)) as Record<string, unknown>;
}

interface ParentRef {
	readonly parent: Record<string, unknown> | unknown[];
	readonly key: string | number;
}

function parentAt(root: Record<string, unknown>, pointer: string): ParentRef | undefined {
	const segments = pathSegments(pointer);
	if (segments.length === 0) return undefined;
	let current: unknown = root;
	for (const segment of segments.slice(0, -1)) {
		current = Array.isArray(current)
			? current[Number(segment)]
			: isRecord(current)
				? current[segment]
				: undefined;
	}
	const key = segments.at(-1)!;
	if (Array.isArray(current)) return { parent: current, key: Number(key) };
	if (isRecord(current)) return { parent: current, key };
	return undefined;
}

function enclosingSchema(
	root: JsonSchema,
	value: Record<string, unknown>,
	pointer: string,
): JsonSchema | undefined {
	const segments = pathSegments(pointer);
	let schema = root;
	for (const segment of segments) {
		schema = deref(root, schema);
		const alternatives = branches(root, schema);
		if (alternatives !== undefined) {
			const current = atPath(value, pointer);
			schema = alternatives.find((branch) => valid(branch, current)) ?? alternatives[0]!;
		}
		if (schema.type === "object") {
			const own = propertiesOf(root, schema).find(([name]) => name === segment)?.[1];
			if (own !== undefined) schema = own;
			else if (isRecord(schema.additionalProperties)) schema = schema.additionalProperties;
			else return undefined;
		} else if (schema.type === "array" && isRecord(schema.items)) {
			schema = schema.items;
		}
	}
	return deref(root, schema);
}

function repairOne(
	value: Record<string, unknown>,
	pointer: string,
	schema: JsonSchema | undefined,
	message: string,
): SettingsRepair | undefined {
	if (pointer === "") return undefined;
	const parent = parentAt(value, pointer);
	if (parent === undefined) return undefined;
	if (schema?.default !== undefined) {
		if (Array.isArray(parent.parent)) parent.parent[parent.key as number] = cloneDefault(schema);
		else parent.parent[parent.key as string] = cloneDefault(schema);
		return { path: pointer, action: "replaced", message };
	}
	if (Array.isArray(parent.parent)) {
		parent.parent.splice(parent.key as number, 1);
		return { path: pointer, action: "dropped", message };
	}
	delete parent.parent[parent.key as string];
	return { path: pointer, action: "removed", message };
}

/** Check and repair one stored object, deduplicating union errors by path. */
export function checkStoredSettings(
	schema: JsonSchema,
	stored: Record<string, unknown>,
): CheckedSettings {
	const value = applyDefaults(schema, stored);
	const repairs: SettingsRepair[] = [];
	const seen = new Set<string>();
	for (let pass = 0; pass < 100; pass++) {
		if (valid(schema, value)) return { value, repairs };
		const errors = schemaErrors(schema, value);
		const candidates = errors.filter((error) => {
			if (error.keyword === "oneOf" || error.keyword === "anyOf") return false;
			const key = `${error.instancePath}\0${error.schemaPath}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
		const error = candidates[0] ?? errors.find((candidate) => candidate.instancePath !== "");
		if (error === undefined) return { value, repairs };
		const direct = schemaAt(schema, error.schemaPath);
		const repair = repairOne(
			value,
			error.instancePath,
			direct ?? enclosingSchema(schema, value, error.instancePath),
			error.message,
		);
		if (repair === undefined) return { value, repairs };
		repairs.push(repair);
	}
	return { value, repairs };
}
