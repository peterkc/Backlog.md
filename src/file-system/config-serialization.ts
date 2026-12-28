import { isDeepStrictEqual } from "node:util";
import { type Document, isCollection, isMap, isNode, isScalar, parseDocument, visit } from "yaml";
import type { BacklogConfig } from "../types/index.ts";

function commentsIn(value: unknown): string {
	if (!isNode(value)) return "";
	const comments: string[] = [];
	visit(value, {
		Node(_key, node) {
			if (node.commentBefore) comments.push(node.commentBefore);
			if (node.comment) comments.push(node.comment);
		},
	});
	return comments.join("\n");
}

/** Update Backlog-owned values in the user's YAML document, preserving custom entries and comments. */
export function serializeConfig(config: BacklogConfig, original: string | undefined, path: string): string {
	const values: Record<string, unknown> = {
		project_name: config.projectName,
		backlog_data_version: config.dataVersion,
		default_assignee: config.defaultAssignee?.length ? config.defaultAssignee : undefined,
		default_reporter: config.defaultReporter || undefined,
		default_status: config.defaultStatus || undefined,
		statuses: config.statuses,
		decision_statuses: config.decisionStatuses,
		labels: config.labels,
		types: config.types?.length ? config.types : undefined,
		priorities: config.priorities?.length ? config.priorities : undefined,
		projects: config.projects?.length ? config.projects : undefined,
		definition_of_done: config.definitionOfDone,
		date_format: config.dateFormat,
		max_column_width: config.maxColumnWidth || undefined,
		default_editor: config.defaultEditor || undefined,
		auto_open_browser: config.autoOpenBrowser,
		hide_empty_columns: config.hideEmptyColumns,
		default_port: config.defaultPort || undefined,
		browser_hostname: config.browserHostname,
		remote_operations: config.remoteOperations,
		auto_commit: config.autoCommit,
		filesystem_only: config.filesystemOnly,
		zero_padded_ids: config.zeroPaddedIds,
		bypass_git_hooks: config.bypassGitHooks,
		auto_assign_document_ids: config.autoAssignDocumentIds,
		check_active_branches: config.checkActiveBranches,
		active_branch_days: config.activeBranchDays,
		onStatusChange: config.onStatusChange || undefined,
		// Backlog never sets this. The file wins, because `config` can be older than the file.
		...(original === undefined && config.beforeTaskSave ? { beforeTaskSave: config.beforeTaskSave } : {}),
		task_prefix: config.prefixes?.task || undefined,
		backlog_directory: config.backlogDirectory || undefined,
	};
	return patchConfigValues(original, path, values);
}

/** Empty, or only comments. Such a file was probably cut off, so it does not show that a project has no settings. */
export function isBlankConfig({ contents }: Document): boolean {
	return !contents || (isScalar(contents) && contents.value === null);
}

/** A project upgrade changes only its own keys and must not fill in unrelated defaults. */
export function patchConfigValues(original: string | undefined, path: string, values: Record<string, unknown>): string {
	try {
		const document: Document = parseDocument(original ?? "", { uniqueKeys: false });
		if (document.errors.length) throw document.errors[0];
		// Filling an empty file would turn off a `beforeTaskSave` that was in it.
		if (original !== undefined && isBlankConfig(document)) throw new Error("the file is empty");
		if (!document.contents) document.contents = document.createNode({});
		if (!isMap(document.contents)) throw new Error("Expected a YAML mapping of settings.");
		const mapping = document.contents;
		const previous = document.toJS() as Record<string, unknown>;
		for (const [key, value] of Object.entries(values)) {
			const pairs = mapping.items.filter((pair) => isScalar(pair.key) && pair.key.value === key);
			const pair = pairs.at(-1);
			let hasAlias = false;
			if (isNode(pair?.value))
				visit(pair.value, {
					Alias() {
						hasAlias = true;
					},
				});
			if (value === undefined) {
				for (const removed of pairs) {
					const comments = [commentsIn(removed.key), commentsIn(removed.value)].filter(Boolean).join("\n");
					if (comments) document.comment = [document.comment, comments].filter(Boolean).join("\n");
				}
				mapping.items = mapping.items.filter((item) => !pairs.includes(item));
			} else if (!pair) {
				document.set(key, document.createNode(value, { flow: Array.isArray(value) }));
			} else if (hasAlias || !isDeepStrictEqual(previous[key], value)) {
				if (isScalar(pair.value) && !Array.isArray(value)) {
					pair.value.value = value;
				} else {
					const replacement = document.createNode(value, { flow: Array.isArray(value) });
					const comments = commentsIn(pair.value);
					if (comments) replacement.commentBefore = comments;
					if (
						(isScalar(pair.value) || isCollection(pair.value)) &&
						(isScalar(replacement) || isCollection(replacement))
					) {
						replacement.anchor = pair.value.anchor;
					}
					pair.value = replacement;
				}
			}
			const editor = key === "default_editor" ? mapping.get(key, true) : undefined;
			if (isScalar(editor)) editor.type = "QUOTE_SINGLE";
		}
		// An owned anchor must neither disappear nor change a custom value through an alias.
		const next = document.toJS() as Record<string, unknown>;
		for (const [key, value] of Object.entries(previous)) {
			if (!Object.hasOwn(values, key) && !isDeepStrictEqual(value, next[key])) {
				throw new Error(`The change would alter preserved setting "${key}" through a YAML reference.`);
			}
		}
		return document.toString({
			defaultStringType: "QUOTE_DOUBLE",
			defaultKeyType: "PLAIN",
			doubleQuotedAsJSON: true,
			flowCollectionPadding: false,
			lineWidth: 0,
		});
	} catch (error) {
		throw new Error(`Cannot save config ${path}: ${(error as Error).message}`, { cause: error });
	}
}
