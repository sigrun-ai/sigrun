/**
 * The pi-schema wire schemas for every block and field (spec §5/§6.1),
 * each compiled once into its own `Validator` (spec §14.2 validation).
 *
 * Design notes:
 * - Schemas are the wire contract, so they deliberately do NOT set
 *   `additionalProperties: false`: unknown props pass through and
 *   channels ignore them (the block-set version governs what exists).
 * - `Tone`, `IconName` and `Format` are enums/patterns built from the
 *   shared constants; an unknown icon name fails here, at the icon
 *   prop's own path.
 * - Bindable props are `Union([literal, Binding])` throughout; the
 *   literal-ness of STRUCTURAL props (`display`, `groups`, `reorder`,
 *   `mode`, field `name`s, `columns`, handler names) is enforced by the
 *   second walk in `validate.ts`, not the schema, so the error can say
 *   "must be a literal" instead of an anyOf mismatch.
 * - Child slots (`children`, `sidebar`, `main`, `detail`,
 *   `columns[].block`, `collection.item`, `form` children, a field's
 *   `list.item`, `page.switcher`, a bulk action's `form.root`) are
 *   deliberately loose here (any object): `validate.ts` walks the tree
 *   and validates every child node against ITS compiled validator, so
 *   one broken block is one precise error instead of a union mismatch
 *   per sibling branch.
 * - `compile` (@earendil-works/pi-schema) builds each validator; its
 *   errors carry a JSON-pointer `path`, relative to the node the
 *   validator ran against.
 */

import {
	arr,
	compile,
	lit,
	map,
	nul,
	num,
	bool,
	int,
	obj,
	opt,
	str,
	tuple,
	union,
	unknown,
	unsafe,
	type JsonSchema,
	type Validator,
} from "@earendil-works/pi-schema";
import { ICON_NAMES } from "@sigrun/shared/blocks";

// ─── atoms ────────────────────────────────────────────────────────────────

/** Any JSON value (spec: null, boolean, number, string, array, object). */
const JsonValue = unsafe({
	anyOf: [
		{ type: "null" },
		{ type: "boolean" },
		{ type: "number" },
		{ type: "string" },
		{ type: "array", items: { $ref: "#/$defs/JsonValue" } },
		{ type: "object" },
	],
});

/** A JSON Pointer binding into the data model (spec §4.2). */
const Binding = obj({ $: str() }, { open: true });

/** Meaning-based tones (spec §10.1). */
const Tone = unsafe({
	type: "string",
	enum: ["neutral", "accent", "good", "warn", "bad", "info"],
});

/** Icons: the closed 49-name set (spec §10.2). */
const IconName = unsafe({ type: "string", enum: ICON_NAMES });

/** Width tokens `s`/`m`/`l`. */
const Size = unsafe({ type: "string", enum: ["s", "m", "l"] });

/** The one width condition with a case (spec §12.2). */
const WidthCondition = unsafe({ type: "string", enum: ["atLeast:regular"] });

/** The v1 format set (spec §5.3), including `currency:<ISO 4217>`. */
const Format = unsafe({
	anyOf: [
		{
			type: "string",
			enum: [
				"number",
				"compact",
				"percent",
				"bytes",
				"duration",
				"datetime",
				"date",
				"time",
				"relative",
			],
		},
		{ type: "string", pattern: "^currency:[A-Za-z]{3}$" },
	],
});

/** `T | Binding` unions for bindable props (referenced by name). */
const BindableString = union([str(), { $ref: "#/$defs/Binding" }]);
const BindableNumber = union([num(), { $ref: "#/$defs/Binding" }]);
const BindableBoolean = union([bool(), { $ref: "#/$defs/Binding" }]);
const BindableJsonValue = union([{ $ref: "#/$defs/JsonValue" }, { $ref: "#/$defs/Binding" }]);
const BindableTone = union([{ $ref: "#/$defs/Tone" }, { $ref: "#/$defs/Binding" }]);
const BindableIcon = union([{ $ref: "#/$defs/IconName" }, { $ref: "#/$defs/Binding" }]);

/** Any object: the loose child slots (validated by the walk, not here). */
const AnyObject = obj({}, { open: true });

/** Props every block may carry (spec §4.1). */
const BlockBase = {
	id: opt(str()),
	visibleAt: opt(WidthCondition),
	fallback: opt(str()),
};

// ─── actions (spec §6.1, verbatim) ────────────────────────────────────────

const CoreTarget = union([
	obj({ conversation: int() }, { open: true }),
	obj({ job: str() }, { open: true }),
	obj({ settings: str() }, { open: true }),
	obj({
		view: obj({
			extension: str(),
			id: str(),
			params: opt(obj({}, { open: true })),
		}),
	}, { open: true }),
]);

/** Block navigation may bind each target leaf; notices keep CoreTarget literal. */
const BoundCoreTarget = union([
	obj({ conversation: union([int(), { $ref: "#/$defs/Binding" }]) }, { open: true }),
	obj({ job: union([str(), { $ref: "#/$defs/Binding" }]) }, { open: true }),
	obj({ settings: union([str(), { $ref: "#/$defs/Binding" }]) }, { open: true }),
	obj({
		view: obj({
			extension: BindableString,
			id: BindableString,
			params: opt(obj({}, { open: true })),
		}),
	}, { open: true }),
]);

const Confirm = obj({
	title: str(),
	body: opt(str()),
	tone: opt(unsafe({ type: "string", enum: ["bad", "warn"] })),
	confirmLabel: opt(str()),
}, { open: true });

const Action = union([
	obj({
		type: lit("submit"),
		name: str(),
		turn: opt(bool()),
		confirm: opt({ $ref: "#/$defs/Confirm" }),
	}, { open: true }),
	obj({
		type: lit("navigate"),
		params: opt(obj({}, { open: true })),
		target: opt({ $ref: "#/$defs/BoundCoreTarget" }),
	}, { open: true }),
	obj({
		type: lit("move"),
		name: str(),
		turn: opt(bool()),
	}, { open: true }),
	obj({
		type: lit("edit"),
		name: str(),
		turn: opt(bool()),
	}, { open: true }),
	obj({ type: lit("open"), url: str() }, { open: true }),
	obj({
		type: lit("copy"),
		text: union([str(), { $ref: "#/$defs/Binding" }]),
	}, { open: true }),
	obj({ type: lit("restart"), confirm: opt({ $ref: "#/$defs/Confirm" }) }, { open: true }),
]);

/** A block-offered button (spec §6.1). */
const ActionButton = obj({
	id: str(),
	label: BindableString,
	icon: opt({ $ref: "#/$defs/IconName" }),
	action: { $ref: "#/$defs/Action" },
}, { open: true });

// ─── field fragments (spec §5.6) ──────────────────────────────────────────

/** The props every field type shares (spec §5.6). */
const FieldBase = {
	name: str(),
	label: BindableString,
	help: opt(BindableString),
	placeholder: opt(BindableString),
	required: opt(bool()),
	disabled: opt(bool()),
	/** §13; settings only. */
	apply: opt(unsafe({ type: "string", enum: ["live", "restart"] })),
	/** Personal override: system display text and the raw system value. */
	inherit: opt(obj({
		system: BindableString,
		raw: { $ref: "#/$defs/Binding" },
	}, { open: true })),
	min: opt(num()),
	max: opt(num()),
	minLength: opt(int()),
	maxLength: opt(int()),
	pattern: opt(str()),
};

/** A `choice` option (spec §5.6). */
const ChoiceOption = obj({
	id: str(),
	label: BindableString,
	description: opt(BindableString),
	tone: opt({ $ref: "#/$defs/Tone" }),
	recommended: opt(bool()),
	preview: opt(str()),
}, { open: true });

// ─── block schemas (spec §5.1–5.5); child slots are loose ─────────────────

const PageBlock = obj({
	...BlockBase,
	type: lit("page"),
	title: BindableString,
	subtitle: opt(BindableString),
	switcher: opt(AnyObject),
	actions: opt(arr({ $ref: "#/$defs/ActionButton" })),
	sidebar: opt(arr(AnyObject)),
	main: arr(AnyObject),
	detail: opt(arr(AnyObject)),
	empty: opt(
		obj({
			icon: { $ref: "#/$defs/IconName" },
			title: str(),
			hint: opt(str()),
		}),
	),
	/** Server-declared compact drill-in (presentation-only). */
	selection: opt(
		obj({
			selected: bool(),
			back: obj({}, { open: true }),
		}),
	),
}, { open: true });

const StackBlock = obj({
	...BlockBase,
	type: lit("stack"),
	children: arr(AnyObject),
	gap: opt(Size),
}, { open: true });

const ColumnsBlock = obj({
	...BlockBase,
	type: lit("columns"),
	children: arr(
		obj({
			weight: opt(num()),
			minWidth: opt(Size),
			block: AnyObject,
		}),
	),
}, { open: true });

const GridBlock = obj({
	...BlockBase,
	type: lit("grid"),
	minItemWidth: Size,
	children: arr(
		obj({
			span: opt(unsafe({ type: ["integer", "string"], enum: [1, 2, "full"] })),
			block: AnyObject,
		}),
	),
}, { open: true });

const SectionBlock = obj({
	...BlockBase,
	type: lit("section"),
	title: opt(BindableString),
	subtitle: opt(BindableString),
	tone: opt(BindableTone),
	collapsible: opt(bool()),
	collapsed: opt(bool()),
	actions: opt(arr({ $ref: "#/$defs/ActionButton" })),
	children: arr(AnyObject),
}, { open: true });

const MarkdownBlock = obj({
	...BlockBase,
	type: lit("markdown"),
	text: BindableString,
}, { open: true });

const FieldsRow = obj({
	label: BindableString,
	value: BindableJsonValue,
	tone: opt(BindableTone),
	icon: opt(BindableIcon),
}, { open: true });

const FieldsBlock = obj({
	...BlockBase,
	type: lit("fields"),
	rows: union([arr(FieldsRow), { $ref: "#/$defs/Binding" }]),
	hideEmpty: opt(bool()),
}, { open: true });

const StatBlock = obj({
	...BlockBase,
	type: lit("stat"),
	label: BindableString,
	value: BindableJsonValue,
	unit: opt(BindableString),
	format: opt(Format),
	tone: opt(BindableTone),
	icon: opt(BindableIcon),
	size: opt(Size),
	caption: opt(BindableString),
	sparkline: opt(arr(num())),
}, { open: true });

const CalloutBlock = obj({
	...BlockBase,
	type: lit("callout"),
	tone: BindableTone,
	title: BindableString,
	body: opt(BindableString),
	actions: opt(arr({ $ref: "#/$defs/ActionButton" })),
}, { open: true });

const ImageBlock = obj({
	...BlockBase,
	type: lit("image"),
	src: BindableString,
	alt: BindableString,
}, { open: true });

const ChartBlock = obj({
	...BlockBase,
	type: lit("chart"),
	title: opt(BindableString),
	x: obj({
		kind: unsafe({ type: "string", enum: ["time", "category", "number"] }),
		format: opt(Format),
		label: opt(BindableString),
	}),
	y: opt(
		obj({
			format: opt(Format),
			unit: opt(BindableString),
			label: opt(BindableString),
			min: opt(num()),
			max: opt(num()),
		}),
	),
	series: arr(
		obj({
			name: BindableString,
			kind: unsafe({ type: "string", enum: ["line", "area", "bar"] }),
			data: union([
				{ $ref: "#/$defs/Binding" },
				arr(tuple([num(), num()])),
			]),
		}),
	),
	stacked: opt(bool()),
	thresholds: opt(
		arr(
			obj({
				at: num(),
				tone: { $ref: "#/$defs/Tone" },
				label: opt(BindableString),
			}),
		),
	),
}, { open: true });

const MeterBlock = obj({
	...BlockBase,
	type: lit("meter"),
	value: BindableNumber,
	min: opt(num()),
	max: opt(num()),
	label: opt(BindableString),
	format: opt(Format),
	thresholds: opt(
		arr(obj({ at: num(), tone: { $ref: "#/$defs/Tone" } })),
	),
}, { open: true });

const LogBlock = obj({
	...BlockBase,
	type: lit("log"),
	// Literal lines are legal (ambient placement requires them — the
	// ambient envelope carries no data document); placements that resolve
	// bindings keep the binding form.
	lines: union([{ $ref: "#/$defs/Binding" }, arr({ $ref: "#/$defs/JsonValue" })]),
	follow: opt(bool()),
	wrap: opt(bool()),
	tones: opt(map({ $ref: "#/$defs/Tone" })),
}, { open: true });

const TreeBlockSchema = obj({
	...BlockBase,
	type: lit("tree"),
	nodes: { $ref: "#/$defs/Binding" },
	onExpand: opt(str()),
	onActivate: opt({ $ref: "#/$defs/Action" }),
}, { open: true });

const DiffBlock = obj({
	...BlockBase,
	type: lit("diff"),
	before: str(),
	after: str(),
	path: opt(str()),
	lang: opt(str()),
}, { open: true });

const DetailsBlock = obj({
	...BlockBase,
	type: lit("details"),
	value: { $ref: "#/$defs/JsonValue" },
}, { open: true });

// ─── collection (spec §5.5) and the card template (§5.5.1) ────────────────

const CardMeta = union([
	obj({ icon: opt(BindableIcon), text: BindableString }, { open: true }),
	obj({
		person: obj({ user: BindableString, name: BindableString }),
	}, { open: true }),
	obj({ time: BindableString, format: opt(Format) }, { open: true }),
]);

const Card = obj({
	eyebrow: opt(BindableString),
	title: BindableString,
	subtitle: opt(BindableString),
	body: opt(BindableString),
	image: opt(BindableString),
	icon: opt(BindableIcon),
	badges: opt(
		arr(obj({ text: BindableString, tone: opt(BindableTone) })),
	),
	meta: opt(arr(CardMeta)),
	metrics: opt(
		arr(
			obj({
				label: BindableString,
				value: BindableJsonValue,
				format: opt(Format),
			}),
		),
	),
	tone: opt(BindableTone),
	actions: opt(arr({ $ref: "#/$defs/ActionButton" })),
	status: opt(
		obj({
			label: BindableString,
			tone: opt(BindableTone),
			spinner: opt(BindableBoolean),
		}),
	),
	quiet: opt(BindableBoolean),
	deps: opt(union([arr(str()), { $ref: "#/$defs/Binding" }])),
}, { open: true });

const BulkAction = obj({
	id: str(),
	label: BindableString,
	icon: opt({ $ref: "#/$defs/IconName" }),
	onSubmit: str(),
	form: opt(obj({ v: num(), root: AnyObject })),
}, { open: true });

const CollectionBlock = obj({
	...BlockBase,
	type: lit("collection"),
	// Literal rows are legal (ambient placement requires them — the
	// ambient envelope carries no data document); placements that resolve
	// bindings keep the binding form.
	items: union([{ $ref: "#/$defs/Binding" }, arr({ $ref: "#/$defs/JsonValue" })]),
	item: AnyObject,
	display: unsafe({
		type: "string",
		enum: ["list", "table", "lanes", "grid", "calendar"],
	}),
	groupBy: opt(str()),
	groups: opt(
		arr(
			obj({
				id: str(),
				title: BindableString,
				tone: opt({ $ref: "#/$defs/Tone" }),
				collapsed: opt(bool()),
			}),
		),
	),
	sort: opt(
		obj({
			field: str(),
			dir: unsafe({ type: "string", enum: ["asc", "desc"] }),
		}),
	),
	select: opt(unsafe({ type: "string", enum: ["single", "multi"] })),
	bulkActions: opt(arr(BulkAction)),
	checkable: opt(str()),
	reorder: opt(
		obj({
			within: opt(bool()),
			across: opt(bool()),
		}),
	),
	children: opt(str()),
	numbered: opt(bool()),
	onMove: opt(str()),
	onCheck: opt(str()),
	onActivate: opt({ $ref: "#/$defs/Action" }),
	columns: opt(
		arr(
			obj({
				field: str(),
				label: BindableString,
				format: opt(Format),
				cell: opt(
					unsafe({ type: "string", enum: ["text", "meter", "badge"] }),
				),
				sortable: opt(bool()),
				priority: opt(unsafe({ type: "string", enum: ["high", "low"] })),
				width: opt(Size),
			}),
		),
	),
	time: opt(
		obj({
			start: str(),
			end: opt(str()),
			allDay: opt(str()),
			range: unsafe({ type: "string", enum: ["month", "week", "day", "agenda"] }),
			onResize: opt(str()),
			onCreate: opt(str()),
		}),
	),
	overflow: opt(unsafe({ type: "string", enum: ["wrap", "scroll"] })),
}, { open: true });

// ─── fields (spec §5.6) ───────────────────────────────────────────────────

const TextField = obj({
	...FieldBase,
	type: lit("text"),
	kind: opt(
		unsafe({ type: "string", enum: ["plain", "search", "email", "url"] }),
	),
	suggest: opt({ $ref: "#/$defs/Binding" }),
}, { open: true });

const LongtextField = obj({
	...FieldBase,
	type: lit("longtext"),
	syntax: opt(
		unsafe({ type: "string", enum: ["plain", "markdown", "code"] }),
	),
	lang: opt(str()),
	rows: opt(int()),
	fill: opt(bool()),
}, { open: true });

const NumberField = obj({
	...FieldBase,
	type: lit("number"),
	step: opt(num()),
	format: opt(Format),
}, { open: true });

const ToggleField = obj({
	...FieldBase,
	type: lit("toggle"),
	default: opt(bool()),
}, { open: true });

const ChoiceField = obj({
	...FieldBase,
	type: lit("choice"),
	options: union([arr(ChoiceOption), { $ref: "#/$defs/Binding" }]),
	multi: opt(bool()),
	presentation: opt(lit("dropdown")),
	allowOther: opt(obj({ label: opt(str()) })),
}, { open: true });

const DateField = obj({
	...FieldBase,
	type: lit("date"),
}, { open: true });

const DatetimeField = obj({
	...FieldBase,
	type: lit("datetime"),
}, { open: true });

const DaterangeField = obj({
	...FieldBase,
	type: lit("daterange"),
	presets: opt(
		arr(
			obj({ id: str(), label: str(), duration: str() }),
		),
	),
}, { open: true });

const SecretField = obj({
	...FieldBase,
	type: lit("secret"),
}, { open: true });

const FileField = obj({
	...FieldBase,
	type: lit("file"),
	accept: opt(str()),
	maxBytes: opt(int()),
	multi: opt(bool()),
	onUpload: str(),
}, { open: true });

const ListField = obj({
	...FieldBase,
	type: lit("list"),
	item: AnyObject,
	reorder: opt(bool()),
}, { open: true });

const EntriesField = obj({
	...FieldBase,
	type: lit("entries"),
	shape: unsafe({ type: "string", enum: ["array", "table"] }),
	item: arr(AnyObject),
	summary: arr(str()),
	key: opt(str()),
	keyLabel: opt(str()),
	reorder: opt(bool()),
}, { open: true });

const VariantField = obj({
	...FieldBase,
	type: lit("variant"),
	discriminator: str(),
	options: arr(
		obj({
			id: str(),
			label: str(),
			children: arr(AnyObject),
		}),
	),
}, { open: true });

const FormBlock = obj({
	...BlockBase,
	type: lit("form"),
	bind: str(),
	mode: unsafe({ type: "string", enum: ["submit", "live", "inline"] }),
	onSubmit: opt(str()),
	submitLabel: opt(BindableString),
	turn: opt(bool()),
	children: arr(AnyObject),
}, { open: true });

// ─── compiling one validator per node kind ────────────────────────────────

/** The shared `$defs` every per-node cyclic compile resolves refs against. */
const DEFS = {
	JsonValue,
	Binding,
	Tone,
	IconName,
	BindableTone,
	BindableIcon,
	CoreTarget,
	BoundCoreTarget,
	Confirm,
	Action,
	ActionButton,
} as const;

/**
 * Compile one schema as the root of its own definition set.
 *
 * The node schemas reference each other by name (`{ $ref: "#/$defs/Tone" }`,
 * `{ $ref: "#/$defs/Action" }`) and recurse through `AnyObject` child slots, so each
 * compile is a document whose `$defs` holds the shared atoms plus THIS node,
 * and whose root is a `$ref` to it. That is the document shape
 * `Type.Cyclic(...).toJSON()` produced, and `compile` resolves it natively
 * (local `$ref`s, `$defs`, and a self-referencing tree).
 */
function compileSelf(self: JsonSchema): Validator {
	return compile({ $defs: { ...DEFS, Self: self }, $ref: "#/$defs/Self" });
}

/** One compiled validator per block type, keyed by its `type` literal. */
const BLOCK_ENTRIES: readonly (readonly [string, ReturnType<typeof compileSelf>])[] = [
	["page", compileSelf(PageBlock)],
	["stack", compileSelf(StackBlock)],
	["columns", compileSelf(ColumnsBlock)],
	["grid", compileSelf(GridBlock)],
	["section", compileSelf(SectionBlock)],
	["markdown", compileSelf(MarkdownBlock)],
	["fields", compileSelf(FieldsBlock)],
	["stat", compileSelf(StatBlock)],
	["callout", compileSelf(CalloutBlock)],
	["image", compileSelf(ImageBlock)],
	["chart", compileSelf(ChartBlock)],
	["meter", compileSelf(MeterBlock)],
	["log", compileSelf(LogBlock)],
	["tree", compileSelf(TreeBlockSchema)],
	["diff", compileSelf(DiffBlock)],
	["details", compileSelf(DetailsBlock)],
	["collection", compileSelf(CollectionBlock)],
	["form", compileSelf(FormBlock)],
];

/** One compiled validator per block type, keyed by its `type` literal. */
export const BLOCK_VALIDATORS: ReadonlyMap<string, Validator> = new Map(BLOCK_ENTRIES);

/** One compiled validator per field type, keyed by its `type` literal. */
const FIELD_ENTRIES: readonly (readonly [string, ReturnType<typeof compileSelf>])[] = [
	["text", compileSelf(TextField)],
	["longtext", compileSelf(LongtextField)],
	["number", compileSelf(NumberField)],
	["toggle", compileSelf(ToggleField)],
	["choice", compileSelf(ChoiceField)],
	["date", compileSelf(DateField)],
	["datetime", compileSelf(DatetimeField)],
	["daterange", compileSelf(DaterangeField)],
	["secret", compileSelf(SecretField)],
	["file", compileSelf(FileField)],
	["list", compileSelf(ListField)],
	["entries", compileSelf(EntriesField)],
	["variant", compileSelf(VariantField)],
];

/** One compiled validator per field type, keyed by its `type` literal. */
export const FIELD_VALIDATORS: ReadonlyMap<string, Validator> = new Map(FIELD_ENTRIES);

/** The compiled validator for `Action` objects (spec §6.1). */
export const ACTION_VALIDATOR: Validator = compileSelf(Action);

/** The compiled validator for action buttons (spec §6.1). */
export const ACTION_BUTTON_VALIDATOR: Validator = compileSelf(ActionButton);

/** The compiled validator for a collection's card template (spec §5.5.1). */
export const CARD_VALIDATOR: Validator = compileSelf(Card);
