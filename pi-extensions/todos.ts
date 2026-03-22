/**
 * Git-backed todo extension.
 *
 * Todos are stored as independent git refs under refs/todos/<id>.
 * Each ref points to a commit whose tree contains a single "todo.md" blob
 * with a human-readable header and markdown body.
 *
 * Format:
 *   id: <hex>
 *   title: <text>
 *   status: <open|closed|done>
 *   tags: <comma-separated>
 *   created_at: <ISO 8601>
 *   assigned_to_session: <session-id or empty>
 *
 *   <markdown body>
 *
 * Settings are read from git config [todos] section.
 * Defaults: gc = true, gcDays = 7.
 *
 * Use `/todos` to bring up the visual todo manager or let the LLM use them
 * naturally via the `todo` tool.
 */
import {
	DynamicBorder,
	copyToClipboard,
	getMarkdownTheme,
	keyHint,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
} from "@mariozechner/pi-coding-agent";
import { StringEnum } from "@mariozechner/pi-ai";
import { Type } from "@sinclair/typebox";
import crypto from "node:crypto";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import fs from "node:fs/promises";
import {
	Container,
	type Focusable,
	Input,
	Key,
	Markdown,
	SelectList,
	Spacer,
	type SelectItem,
	Text,
	TUI,
	fuzzyMatch,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@mariozechner/pi-tui";

const execFile = promisify(execFileCb);

// ─── Constants ───────────────────────────────────────────────────────

const REFS_PREFIX = "refs/todos/";
const TODO_FILENAME = "todo.md";
const TODO_ID_PREFIX = "TODO-";
const TODO_ID_PATTERN = /^[a-f0-9]{8}$/i;
const LOCK_FILENAME = "todos.lock";
const LOCK_TTL_MS = 30 * 60 * 1000;
const DEFAULT_GC = true;
const DEFAULT_GC_DAYS = 7;

// ─── Types ───────────────────────────────────────────────────────────

interface TodoFrontMatter {
	id: string;
	title: string;
	tags: string[];
	status: string;
	created_at: string;
	assigned_to_session?: string;
}

interface TodoRecord extends TodoFrontMatter {
	body: string;
}

interface TodoSettings {
	gc: boolean;
	gcDays: number;
}

interface LockInfo {
	pid: number;
	session?: string | null;
	created_at: string;
}

type KeybindingMatcher = {
	matches: (keyData: string, keybindingId: string) => boolean;
};

type TodoOverlayAction = "back" | "work";

type TodoMenuAction =
	| "work"
	| "refine"
	| "close"
	| "reopen"
	| "release"
	| "delete"
	| "copyText"
	| "view";

type TodoToolDetails =
	| { action: "list" | "list-all"; todos: TodoFrontMatter[]; currentSessionId?: string; error?: string }
	| {
			action: "get" | "create" | "update" | "append" | "delete" | "claim" | "release";
			todo: TodoRecord;
			error?: string;
	  }


// ─── Git plumbing ────────────────────────────────────────────────────

async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await execFile("git", args, {
		cwd, maxBuffer: 10 * 1024 * 1024,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
	});
	return stdout.trimEnd();
}

async function gitOrNull(cwd: string, ...args: string[]): Promise<string | null> {
	try {
		return await git(cwd, ...args);
	} catch {
		return null;
	}
}

async function isGitRepo(cwd: string): Promise<boolean> {
	const result = await gitOrNull(cwd, "rev-parse", "--is-inside-work-tree");
	return result === "true";
}

async function getGitDir(cwd: string): Promise<string> {
	return git(cwd, "rev-parse", "--absolute-git-dir");
}

async function gitConfigGet(cwd: string, key: string): Promise<string | null> {
	return gitOrNull(cwd, "config", "--get", key);
}

/** Create a blob, tree, and commit for a todo, then update the ref. */
async function writeTodoRef(
	cwd: string,
	id: string,
	content: string,
	message: string,
): Promise<void> {
	const blobSha = await gitWithStdin(cwd, content, "hash-object", "-w", "--stdin");
	const treeLine = `100644 blob ${blobSha}\t${TODO_FILENAME}`;
	const treeSha = await gitWithStdin(cwd, treeLine, "mktree");

	const ref = `${REFS_PREFIX}${id}`;
	const parentSha = await gitOrNull(cwd, "rev-parse", "--verify", ref);
	const commitArgs = ["commit-tree", treeSha, "-m", message];
	if (parentSha) {
		commitArgs.push("-p", parentSha);
	}
	let commitSha: string;
	try {
		commitSha = await git(cwd, ...commitArgs);
	} catch (error: any) {
		const msg = error?.stderr || error?.message || "";
		if (msg.includes("empty ident") || msg.includes("user.name") || msg.includes("user.email")) {
			throw new Error("Git user identity not configured. Set user.name and user.email in your git config.");
		}
		throw error;
	}
	await git(cwd, "update-ref", ref, commitSha);
}

async function gitWithStdin(cwd: string, input: string, ...args: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		const proc = execFileCb("git", args, {
			cwd, maxBuffer: 10 * 1024 * 1024,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		}, (err, stdout) => {
			if (err) reject(err);
			else resolve(stdout.trimEnd());
		});
		proc.stdin?.write(input);
		proc.stdin?.end();
	});
}

async function readTodoRef(cwd: string, id: string): Promise<string | null> {
	const ref = `${REFS_PREFIX}${id}`;
	return gitOrNull(cwd, "show", `${ref}:${TODO_FILENAME}`);
}

async function deleteTodoRef(cwd: string, id: string): Promise<boolean> {
	const ref = `${REFS_PREFIX}${id}`;
	try {
		await git(cwd, "update-ref", "-d", ref);
		return true;
	} catch {
		return false;
	}
}

async function listTodoRefs(cwd: string): Promise<string[]> {
	const output = await gitOrNull(cwd, "for-each-ref", "--format=%(refname)", REFS_PREFIX);
	if (!output) return [];
	return output
		.split("\n")
		.filter(Boolean)
		.map((ref) => ref.slice(REFS_PREFIX.length));
}

/** Batch-read all todo contents in a single git process. */
async function batchReadTodos(cwd: string, ids: string[]): Promise<Map<string, string>> {
	if (!ids.length) return new Map();
	const queries = ids.map((id) => `${REFS_PREFIX}${id}:${TODO_FILENAME}`).join("\n");
	const results = new Map<string, string>();

	return new Promise((resolve, reject) => {
		// Collect raw output as a Buffer to handle byte-level size offsets correctly,
		// since cat-file --batch reports sizes in bytes, not characters.
		const chunks: Buffer[] = [];
		const proc = execFileCb("git", ["cat-file", "--batch"], {
			cwd, maxBuffer: 10 * 1024 * 1024,
			encoding: "buffer",
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		} as any, (err) => {
			if (err) { reject(err); return; }

			const buf = Buffer.concat(chunks);
			let pos = 0;

			// cat-file --batch output format per object:
			// <sha> <type> <size>\n<content>\n
			// or: <query> missing\n
			for (const id of ids) {
				const headerEnd = buf.indexOf(0x0a, pos); // find \n
				if (headerEnd === -1) break;
				const header = buf.slice(pos, headerEnd).toString("utf8");
				if (header.endsWith("missing")) {
					pos = headerEnd + 1;
					continue;
				}
				const sizeStr = header.split(" ").pop();
				const size = parseInt(sizeStr || "0", 10);
				const contentStart = headerEnd + 1;
				const content = buf.slice(contentStart, contentStart + size).toString("utf8");
				results.set(id, content);
				pos = contentStart + size + 1; // +1 for trailing newline
			}
			resolve(results);
		});
		proc.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
		proc.stdin?.write(queries);
		proc.stdin?.end();
	});
}

// ─── Sanitization ────────────────────────────────────────────────────

/** Strip newlines from a header field value to prevent header injection. */
function sanitizeHeaderValue(value: string): string {
	return value.replace(/[\r\n]/g, " ").trim();
}

/** Strip ANSI escape sequences from untrusted text before display. */
function stripAnsi(text: string): string {
	// Matches all ANSI escape sequences: CSI, OSC, and simple ESC sequences
	return text.replace(/\x1b\[[0-9;]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b[^[\]()][^\x1b]*/g, "");
}

/** Sanitize a todo record from untrusted sources (e.g. fetched from remote). */
function sanitizeTodoRecord(todo: TodoRecord): TodoRecord {
	return {
		id: todo.id,
		title: sanitizeHeaderValue(todo.title),
		tags: todo.tags.map((t) => sanitizeHeaderValue(t)),
		status: sanitizeHeaderValue(todo.status),
		created_at: sanitizeHeaderValue(todo.created_at),
		assigned_to_session: todo.assigned_to_session
			? sanitizeHeaderValue(todo.assigned_to_session)
			: undefined,
		body: stripAnsi(todo.body),
	};
}

// ─── Todo serialization ─────────────────────────────────────────────

function serializeTodo(todo: TodoRecord): string {
	const lines: string[] = [];
	lines.push(`id: ${sanitizeHeaderValue(todo.id)}`);
	lines.push(`title: ${sanitizeHeaderValue(todo.title)}`);
	lines.push(`status: ${sanitizeHeaderValue(todo.status)}`);
	lines.push(`tags: ${todo.tags.map(sanitizeHeaderValue).join(", ")}`);
	lines.push(`created_at: ${sanitizeHeaderValue(todo.created_at)}`);
	if (todo.assigned_to_session) {
		lines.push(`assigned_to_session: ${sanitizeHeaderValue(todo.assigned_to_session)}`);
	}
	lines.push("");
	if (todo.body.trim()) {
		lines.push(todo.body.trim());
		lines.push("");
	}
	return lines.join("\n");
}

function parseTodo(content: string, idFallback: string): TodoRecord {
	const record: TodoRecord = {
		id: idFallback,
		title: "",
		tags: [],
		status: "open",
		created_at: "",
		assigned_to_session: undefined,
		body: "",
	};

	const lines = content.split("\n");
	let bodyStartIndex = lines.length; // default: no body

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (line === "") {
			bodyStartIndex = i + 1;
			break;
		}
		const colonIndex = line.indexOf(": ");
		if (colonIndex === -1) {
			// Non-header line before blank line — treat rest as body
			bodyStartIndex = i;
			break;
		}
		const key = line.slice(0, colonIndex).trim();
		const value = line.slice(colonIndex + 2).trim();
		switch (key) {
			case "id":
				record.id = value || idFallback;
				break;
			case "title":
				record.title = value;
				break;
			case "status":
				record.status = value || "open";
				break;
			case "tags":
				record.tags = value
					? value.split(",").map((t) => t.trim()).filter(Boolean)
					: [];
				break;
			case "created_at":
				record.created_at = value;
				break;
			case "assigned_to_session":
				record.assigned_to_session = value || undefined;
				break;
		}
	}

	record.body = lines.slice(bodyStartIndex).join("\n").trim();
	return sanitizeTodoRecord(record);
}

// ─── ID helpers ──────────────────────────────────────────────────────

function formatTodoId(id: string): string {
	return `${TODO_ID_PREFIX}${id}`;
}

function normalizeTodoId(id: string): string {
	let trimmed = id.trim();
	if (trimmed.startsWith("#")) trimmed = trimmed.slice(1);
	if (trimmed.toUpperCase().startsWith(TODO_ID_PREFIX)) {
		trimmed = trimmed.slice(TODO_ID_PREFIX.length);
	}
	return trimmed;
}

function validateTodoId(id: string): { id: string } | { error: string } {
	const normalized = normalizeTodoId(id);
	if (!normalized || !TODO_ID_PATTERN.test(normalized)) {
		return { error: "Invalid todo id. Expected TODO-<hex>." };
	}
	return { id: normalized.toLowerCase() };
}

function displayTodoId(id: string): string {
	return formatTodoId(normalizeTodoId(id));
}

async function generateTodoId(cwd: string): Promise<string> {
	const existing = new Set(await listTodoRefs(cwd));
	for (let attempt = 0; attempt < 10; attempt++) {
		const id = crypto.randomBytes(4).toString("hex");
		if (!existing.has(id)) return id;
	}
	throw new Error("Failed to generate unique todo id");
}

// ─── Status helpers ──────────────────────────────────────────────────

function isTodoClosed(status: string): boolean {
	return ["closed", "done"].includes(status.toLowerCase());
}

function clearAssignmentIfClosed(todo: TodoFrontMatter): void {
	if (isTodoClosed(todo.status)) {
		todo.assigned_to_session = undefined;
	}
}

function getTodoTitle(todo: TodoFrontMatter): string {
	return todo.title || "(untitled)";
}

function getTodoStatus(todo: TodoFrontMatter): string {
	return todo.status || "open";
}

// ─── Settings ────────────────────────────────────────────────────────

async function readSettings(cwd: string): Promise<TodoSettings> {
	const gcStr = await gitConfigGet(cwd, "todos.gc");
	const gcDaysStr = await gitConfigGet(cwd, "todos.gcdays");
	const gc = gcStr !== null ? gcStr === "true" : DEFAULT_GC;
	const gcDays = gcDaysStr !== null && Number.isFinite(Number(gcDaysStr))
		? Math.max(0, Math.floor(Number(gcDaysStr)))
		: DEFAULT_GC_DAYS;
	return { gc, gcDays };
}

// ─── Locking ─────────────────────────────────────────────────────────

function getLockPath(gitDir: string): string {
	return path.join(gitDir, LOCK_FILENAME);
}

async function acquireLock(
	cwd: string,
	ctx: ExtensionContext,
): Promise<(() => Promise<void>) | { error: string }> {
	const gitDir = await getGitDir(cwd);
	const lockPath = getLockPath(gitDir);
	const now = Date.now();
	const session = ctx.sessionManager.getSessionFile();

	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const handle = await fs.open(lockPath, "wx");
			const info: LockInfo = {
				pid: process.pid,
				session,
				created_at: new Date(now).toISOString(),
			};
			await handle.writeFile(JSON.stringify(info, null, 2), "utf8");
			await handle.close();
			return async () => {
				try {
					await fs.unlink(lockPath);
				} catch { /* ignore */ }
			};
		} catch (error: any) {
			if (error?.code !== "EEXIST") {
				return { error: `Failed to acquire lock: ${error?.message ?? "unknown error"}` };
			}
			const stats = await fs.stat(lockPath).catch(() => null);
			const lockAge = stats ? now - stats.mtimeMs : LOCK_TTL_MS + 1;
			if (lockAge <= LOCK_TTL_MS) {
				let info: LockInfo | null = null;
				try {
					info = JSON.parse(await fs.readFile(lockPath, "utf8")) as LockInfo;
				} catch { /* ignore */ }
				const owner = info?.session ? ` (session ${info.session})` : "";
				return { error: `Todos are locked${owner}. Try again later.` };
			}
			if (!ctx.hasUI) {
				return { error: "Todos lock is stale; rerun in interactive mode to steal it." };
			}
			const ok = await ctx.ui.confirm("Todos locked", "The lock appears stale. Steal it?");
			if (!ok) return { error: "Todos remain locked." };
			await fs.unlink(lockPath).catch(() => undefined);
		}
	}
	return { error: "Failed to acquire todos lock." };
}

async function withLock<T>(
	cwd: string,
	ctx: ExtensionContext,
	fn: () => Promise<T>,
): Promise<T | { error: string }> {
	const lock = await acquireLock(cwd, ctx);
	if (typeof lock === "object" && "error" in lock) return lock;
	try {
		return await fn();
	} finally {
		await lock();
	}
}

// ─── CRUD operations ─────────────────────────────────────────────────

async function listTodos(cwd: string): Promise<TodoFrontMatter[]> {
	const ids = await listTodoRefs(cwd);
	if (!ids.length) return [];

	const contents = await batchReadTodos(cwd, ids);
	const todos: TodoFrontMatter[] = [];
	for (const [id, content] of contents) {
		try {
			const parsed = parseTodo(content, id);
			todos.push({
				id: parsed.id,
				title: parsed.title,
				tags: parsed.tags,
				status: parsed.status,
				created_at: parsed.created_at,
				assigned_to_session: parsed.assigned_to_session,
			});
		} catch { /* skip unreadable */ }
	}
	return sortTodos(todos);
}

async function getTodo(cwd: string, id: string): Promise<TodoRecord | null> {
	const content = await readTodoRef(cwd, id);
	if (!content) return null;
	return parseTodo(content, id);
}

async function createTodo(
	cwd: string,
	params: { title: string; tags?: string[]; status?: string; body?: string },
	ctx: ExtensionContext,
): Promise<TodoRecord | { error: string }> {
	return withLock(cwd, ctx, async () => {
		const id = await generateTodoId(cwd);
		const todo: TodoRecord = {
			id,
			title: params.title,
			tags: params.tags ?? [],
			status: params.status ?? "open",
			created_at: new Date().toISOString(),
			body: params.body ?? "",
		};
		await writeTodoRef(cwd, id, serializeTodo(todo), `create: ${todo.title}`);
		return todo;
	});
}

async function updateTodo(
	cwd: string,
	id: string,
	params: { title?: string; status?: string; tags?: string[]; body?: string },
	ctx: ExtensionContext,
): Promise<TodoRecord | { error: string }> {
	return withLock(cwd, ctx, async () => {
		const existing = await getTodo(cwd, id);
		if (!existing) return { error: `Todo ${displayTodoId(id)} not found` };

		if (params.title !== undefined) existing.title = params.title;
		if (params.status !== undefined) existing.status = params.status;
		if (params.tags !== undefined) existing.tags = params.tags;
		if (params.body !== undefined) existing.body = params.body;
		if (!existing.created_at) existing.created_at = new Date().toISOString();
		clearAssignmentIfClosed(existing);

		const msgParts: string[] = [];
		if (params.status !== undefined) msgParts.push(`status → ${params.status}`);
		if (params.title !== undefined) msgParts.push(`title: ${params.title}`);
		const msg = msgParts.length
			? `update: ${formatTodoId(id)} ${msgParts.join(", ")}`
			: `update: ${formatTodoId(id)}`;

		await writeTodoRef(cwd, id, serializeTodo(existing), msg);
		return existing;
	});
}

async function appendTodo(
	cwd: string,
	id: string,
	text: string,
	ctx: ExtensionContext,
): Promise<TodoRecord | { error: string }> {
	return withLock(cwd, ctx, async () => {
		const existing = await getTodo(cwd, id);
		if (!existing) return { error: `Todo ${displayTodoId(id)} not found` };
		if (!text.trim()) return existing;
		const spacer = existing.body.trim().length ? "\n\n" : "";
		existing.body = `${existing.body.replace(/\s+$/, "")}${spacer}${text.trim()}\n`;
		await writeTodoRef(cwd, id, serializeTodo(existing), `append: ${formatTodoId(id)}`);
		return existing;
	});
}

async function deleteTodo(
	cwd: string,
	id: string,
	ctx: ExtensionContext,
): Promise<TodoRecord | { error: string }> {
	return withLock(cwd, ctx, async () => {
		const existing = await getTodo(cwd, id);
		if (!existing) return { error: `Todo ${displayTodoId(id)} not found` };
		const deleted = await deleteTodoRef(cwd, id);
		if (!deleted) return { error: `Failed to delete ${displayTodoId(id)}` };
		return existing;
	});
}

async function claimTodo(
	cwd: string,
	id: string,
	ctx: ExtensionContext,
	force = false,
): Promise<TodoRecord | { error: string }> {
	const sessionId = ctx.sessionManager.getSessionId();
	return withLock(cwd, ctx, async () => {
		const existing = await getTodo(cwd, id);
		if (!existing) return { error: `Todo ${displayTodoId(id)} not found` };
		if (isTodoClosed(existing.status)) return { error: `Todo ${displayTodoId(id)} is closed` };
		const assigned = existing.assigned_to_session;
		if (assigned && assigned !== sessionId && !force) {
			return { error: `Todo ${displayTodoId(id)} is already assigned to session ${assigned}. Use force to override.` };
		}
		if (assigned !== sessionId) {
			existing.assigned_to_session = sessionId;
			await writeTodoRef(cwd, id, serializeTodo(existing), `claim: ${formatTodoId(id)}`);
		}
		return existing;
	});
}

async function releaseTodo(
	cwd: string,
	id: string,
	ctx: ExtensionContext,
	force = false,
): Promise<TodoRecord | { error: string }> {
	const sessionId = ctx.sessionManager.getSessionId();
	return withLock(cwd, ctx, async () => {
		const existing = await getTodo(cwd, id);
		if (!existing) return { error: `Todo ${displayTodoId(id)} not found` };
		const assigned = existing.assigned_to_session;
		if (!assigned) return existing;
		if (assigned !== sessionId && !force) {
			return { error: `Todo ${displayTodoId(id)} is assigned to session ${assigned}. Use force to release.` };
		}
		existing.assigned_to_session = undefined;
		await writeTodoRef(cwd, id, serializeTodo(existing), `release: ${formatTodoId(id)}`);
		return existing;
	});
}

// ─── Garbage collection ──────────────────────────────────────────────

async function garbageCollect(cwd: string, settings: TodoSettings): Promise<void> {
	if (!settings.gc) return;
	const todos = await listTodos(cwd);
	const cutoff = Date.now() - settings.gcDays * 24 * 60 * 60 * 1000;
	const toDelete: string[] = [];
	for (const todo of todos) {
		if (!isTodoClosed(todo.status)) continue;
		const createdAt = Date.parse(todo.created_at);
		if (!Number.isFinite(createdAt)) continue;
		if (createdAt < cutoff) toDelete.push(todo.id);
	}
	if (!toDelete.length) return;
	// Batch delete via update-ref --stdin
	const commands = toDelete.map((id) => `delete ${REFS_PREFIX}${id}`).join("\n");
	await gitWithStdin(cwd, commands + "\n", "update-ref", "--stdin");
}

// ─── Sorting & filtering ────────────────────────────────────────────

/** Sort: assigned first, then open, then closed. Within each group, by created_at. */
function compareTodos(a: TodoFrontMatter, b: TodoFrontMatter): number {
	const aClosed = isTodoClosed(a.status);
	const bClosed = isTodoClosed(b.status);
	if (aClosed !== bClosed) return aClosed ? 1 : -1;
	const aAssigned = !aClosed && Boolean(a.assigned_to_session);
	const bAssigned = !bClosed && Boolean(b.assigned_to_session);
	if (aAssigned !== bAssigned) return aAssigned ? -1 : 1;
	return (a.created_at || "").localeCompare(b.created_at || "");
}

function sortTodos(todos: TodoFrontMatter[]): TodoFrontMatter[] {
	return [...todos].sort(compareTodos);
}

function buildTodoSearchText(todo: TodoFrontMatter): string {
	const tags = todo.tags.join(" ");
	const assignment = todo.assigned_to_session ? `assigned:${todo.assigned_to_session}` : "";
	return `${formatTodoId(todo.id)} ${todo.id} ${todo.title} ${tags} ${todo.status} ${assignment}`.trim();
}

function filterTodos(todos: TodoFrontMatter[], query: string): TodoFrontMatter[] {
	const trimmed = query.trim();
	if (!trimmed) return todos;
	const tokens = trimmed.split(/\s+/).filter(Boolean);
	if (!tokens.length) return todos;

	const matches: Array<{ todo: TodoFrontMatter; score: number }> = [];
	for (const todo of todos) {
		const text = buildTodoSearchText(todo);
		let totalScore = 0;
		let matched = true;
		for (const token of tokens) {
			const result = fuzzyMatch(token, text);
			if (!result.matches) { matched = false; break; }
			totalScore += result.score;
		}
		if (matched) matches.push({ todo, score: totalScore });
	}

	return matches
		.sort((a, b) => {
			const cmp = compareTodos(a.todo, b.todo);
			return cmp !== 0 ? cmp : a.score - b.score;
		})
		.map((m) => m.todo);
}

// ─── Display helpers ─────────────────────────────────────────────────

function splitTodosByAssignment(todos: TodoFrontMatter[]): {
	assignedTodos: TodoFrontMatter[];
	openTodos: TodoFrontMatter[];
	closedTodos: TodoFrontMatter[];
} {
	const assignedTodos: TodoFrontMatter[] = [];
	const openTodos: TodoFrontMatter[] = [];
	const closedTodos: TodoFrontMatter[] = [];
	for (const todo of todos) {
		if (isTodoClosed(getTodoStatus(todo))) {
			closedTodos.push(todo);
		} else if (todo.assigned_to_session) {
			assignedTodos.push(todo);
		} else {
			openTodos.push(todo);
		}
	}
	return { assignedTodos, openTodos, closedTodos };
}

function formatAssignmentSuffix(todo: TodoFrontMatter): string {
	return todo.assigned_to_session ? ` (assigned: ${todo.assigned_to_session})` : "";
}

function renderAssignmentSuffix(theme: Theme, todo: TodoFrontMatter, currentSessionId?: string): string {
	if (!todo.assigned_to_session) return "";
	const isCurrent = todo.assigned_to_session === currentSessionId;
	const color = isCurrent ? "success" : "dim";
	const suffix = isCurrent ? ", current" : "";
	return theme.fg(color, ` (assigned: ${todo.assigned_to_session}${suffix})`);
}

function formatTodoHeading(todo: TodoFrontMatter): string {
	const tagText = todo.tags.length ? ` [${todo.tags.join(", ")}]` : "";
	return `${formatTodoId(todo.id)} ${getTodoTitle(todo)}${tagText}${formatAssignmentSuffix(todo)}`;
}

function formatTodoList(todos: TodoFrontMatter[]): string {
	if (!todos.length) return "No todos.";
	const { assignedTodos, openTodos, closedTodos } = splitTodosByAssignment(todos);
	const lines: string[] = [];
	const pushSection = (label: string, sectionTodos: TodoFrontMatter[]) => {
		lines.push(`${label} (${sectionTodos.length}):`);
		if (!sectionTodos.length) { lines.push("  none"); return; }
		for (const todo of sectionTodos) lines.push(`  ${formatTodoHeading(todo)}`);
	};
	pushSection("Assigned todos", assignedTodos);
	pushSection("Open todos", openTodos);
	pushSection("Closed todos", closedTodos);
	return lines.join("\n");
}

function serializeTodoForAgent(todo: TodoRecord): string {
	return JSON.stringify({ ...todo, id: formatTodoId(todo.id) }, null, 2);
}

function serializeTodoListForAgent(todos: TodoFrontMatter[]): string {
	const { assignedTodos, openTodos, closedTodos } = splitTodosByAssignment(todos);
	const mapTodo = (todo: TodoFrontMatter) => ({ ...todo, id: formatTodoId(todo.id) });
	return JSON.stringify(
		{ assigned: assignedTodos.map(mapTodo), open: openTodos.map(mapTodo), closed: closedTodos.map(mapTodo) },
		null, 2,
	);
}

function renderTodoHeading(theme: Theme, todo: TodoFrontMatter, currentSessionId?: string): string {
	const closed = isTodoClosed(getTodoStatus(todo));
	const titleColor = closed ? "dim" : "text";
	const tagText = todo.tags.length ? theme.fg("dim", ` [${todo.tags.join(", ")}]`) : "";
	const assignmentText = renderAssignmentSuffix(theme, todo, currentSessionId);
	return (
		theme.fg("accent", formatTodoId(todo.id)) + " " +
		theme.fg(titleColor, getTodoTitle(todo)) + tagText + assignmentText
	);
}

function renderTodoList(theme: Theme, todos: TodoFrontMatter[], expanded: boolean, currentSessionId?: string): string {
	if (!todos.length) return theme.fg("dim", "No todos");
	const { assignedTodos, openTodos, closedTodos } = splitTodosByAssignment(todos);
	const lines: string[] = [];
	const pushSection = (label: string, sectionTodos: TodoFrontMatter[]) => {
		lines.push(theme.fg("muted", `${label} (${sectionTodos.length})`));
		if (!sectionTodos.length) { lines.push(theme.fg("dim", "  none")); return; }
		const maxItems = expanded ? sectionTodos.length : Math.min(sectionTodos.length, 3);
		for (let i = 0; i < maxItems; i++) {
			lines.push(`  ${renderTodoHeading(theme, sectionTodos[i], currentSessionId)}`);
		}
		if (!expanded && sectionTodos.length > maxItems) {
			lines.push(theme.fg("dim", `  ... ${sectionTodos.length - maxItems} more`));
		}
	};
	const sections = [
		{ label: "Assigned todos", todos: assignedTodos },
		{ label: "Open todos", todos: openTodos },
		{ label: "Closed todos", todos: closedTodos },
	];
	sections.forEach((section, index) => {
		if (index > 0) lines.push("");
		pushSection(section.label, section.todos);
	});
	return lines.join("\n");
}

function renderTodoDetail(theme: Theme, todo: TodoRecord, expanded: boolean): string {
	const summary = renderTodoHeading(theme, todo);
	if (!expanded) return summary;
	const tags = todo.tags.length ? todo.tags.join(", ") : "none";
	const bodyText = todo.body?.trim() || "No details yet.";
	const bodyLines = bodyText.split("\n");
	return [
		summary,
		theme.fg("muted", `Status: ${getTodoStatus(todo)}`),
		theme.fg("muted", `Tags: ${tags}`),
		theme.fg("muted", `Created: ${todo.created_at || "unknown"}`),
		"",
		theme.fg("muted", "Body:"),
		...bodyLines.map((line) => theme.fg("text", `  ${line}`)),
	].join("\n");
}

function appendExpandHint(theme: Theme, text: string): string {
	return `${text}\n${theme.fg("dim", `(${keyHint("app.tools.expand", "to expand")})`)}`;
}

function buildRefinePrompt(todoId: string, title: string): string {
	return (
		`let's refine task ${formatTodoId(todoId)} "${title}": ` +
		"Ask me for the missing details needed to refine the todo together. Do not rewrite the todo yet and do not make assumptions. " +
		"Ask clear, concrete questions and wait for my answers before drafting any structured description.\n\n"
	);
}

// ─── TUI components ─────────────────────────────────────────────────

class TodoSelectorComponent extends Container implements Focusable {
	private searchInput: Input;
	private listContainer: Container;
	private allTodos: TodoFrontMatter[];
	private filteredTodos: TodoFrontMatter[];
	private selectedIndex = 0;
	private onSelectCallback: (todo: TodoFrontMatter) => void;
	private onCancelCallback: () => void;
	private tui: TUI;
	private theme: Theme;
	private keybindings: KeybindingMatcher;
	private headerText: Text;
	private hintText: Text;
	private currentSessionId?: string;

	private _focused = false;
	get focused(): boolean { return this._focused; }
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(
		tui: TUI,
		theme: Theme,
		keybindings: KeybindingMatcher,
		todos: TodoFrontMatter[],
		onSelect: (todo: TodoFrontMatter) => void,
		onCancel: () => void,
		initialSearchInput?: string,
		currentSessionId?: string,
		private onQuickAction?: (todo: TodoFrontMatter, action: "work" | "refine") => void,
	) {
		super();
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.currentSessionId = currentSessionId;
		this.allTodos = todos;
		this.filteredTodos = todos;
		this.onSelectCallback = onSelect;
		this.onCancelCallback = onCancel;

		this.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		this.addChild(new Spacer(1));
		this.headerText = new Text("", 1, 0);
		this.addChild(this.headerText);
		this.addChild(new Spacer(1));
		this.searchInput = new Input();
		if (initialSearchInput) this.searchInput.setValue(initialSearchInput);
		this.searchInput.onSubmit = () => {
			const selected = this.filteredTodos[this.selectedIndex];
			if (selected) this.onSelectCallback(selected);
		};
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));
		this.listContainer = new Container();
		this.addChild(this.listContainer);
		this.addChild(new Spacer(1));
		this.hintText = new Text("", 1, 0);
		this.addChild(this.hintText);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));

		this.updateHeader();
		this.updateHints();
		this.applyFilter(this.searchInput.getValue());
	}

	setTodos(todos: TodoFrontMatter[]): void {
		this.allTodos = todos;
		this.updateHeader();
		this.applyFilter(this.searchInput.getValue());
		this.tui.requestRender();
	}

	getSearchValue(): string { return this.searchInput.getValue(); }

	private updateHeader(): void {
		const openCount = this.allTodos.filter((t) => !isTodoClosed(t.status)).length;
		const closedCount = this.allTodos.length - openCount;
		const title = `Todos (${openCount} open, ${closedCount} closed)`;
		this.headerText.setText(this.theme.fg("accent", this.theme.bold(title)));
	}

	private updateHints(): void {
		this.hintText.setText(this.theme.fg("dim",
			"Type to search • ↑↓ select • Enter actions • Ctrl+Shift+W work • Ctrl+Shift+R refine • Esc close",
		));
	}

	private applyFilter(query: string): void {
		this.filteredTodos = filterTodos(this.allTodos, query);
		this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.filteredTodos.length - 1));
		this.updateList();
	}

	private updateList(): void {
		this.listContainer.clear();
		if (!this.filteredTodos.length) {
			this.listContainer.addChild(new Text(this.theme.fg("muted", "  No matching todos"), 0, 0));
			return;
		}
		const maxVisible = 10;
		const startIndex = Math.max(0, Math.min(this.selectedIndex - Math.floor(maxVisible / 2), this.filteredTodos.length - maxVisible));
		const endIndex = Math.min(startIndex + maxVisible, this.filteredTodos.length);
		for (let i = startIndex; i < endIndex; i++) {
			const todo = this.filteredTodos[i];
			if (!todo) continue;
			const isSelected = i === this.selectedIndex;
			const closed = isTodoClosed(todo.status);
			const prefix = isSelected ? this.theme.fg("accent", "→ ") : "  ";
			const titleColor = isSelected ? "accent" : closed ? "dim" : "text";
			const statusColor = closed ? "dim" : "success";
			const tagText = todo.tags.length ? ` [${todo.tags.join(", ")}]` : "";
			const assignmentText = renderAssignmentSuffix(this.theme, todo, this.currentSessionId);
			const line =
				prefix +
				this.theme.fg("accent", formatTodoId(todo.id)) + " " +
				this.theme.fg(titleColor, todo.title || "(untitled)") +
				this.theme.fg("muted", tagText) +
				assignmentText + " " +
				this.theme.fg(statusColor, `(${todo.status || "open"})`);
			this.listContainer.addChild(new Text(line, 0, 0));
		}
		if (startIndex > 0 || endIndex < this.filteredTodos.length) {
			this.listContainer.addChild(new Text(
				this.theme.fg("dim", `  (${this.selectedIndex + 1}/${this.filteredTodos.length})`), 0, 0,
			));
		}
	}

	handleInput(keyData: string): void {
		const kb = this.keybindings;
		if (kb.matches(keyData, "tui.select.up")) {
			if (!this.filteredTodos.length) return;
			this.selectedIndex = this.selectedIndex === 0 ? this.filteredTodos.length - 1 : this.selectedIndex - 1;
			this.updateList(); return;
		}
		if (kb.matches(keyData, "tui.select.down")) {
			if (!this.filteredTodos.length) return;
			this.selectedIndex = this.selectedIndex === this.filteredTodos.length - 1 ? 0 : this.selectedIndex + 1;
			this.updateList(); return;
		}
		if (kb.matches(keyData, "tui.select.confirm")) {
			const selected = this.filteredTodos[this.selectedIndex];
			if (selected) this.onSelectCallback(selected); return;
		}
		if (kb.matches(keyData, "tui.select.cancel")) { this.onCancelCallback(); return; }
		if (matchesKey(keyData, Key.ctrlShift("r"))) {
			const selected = this.filteredTodos[this.selectedIndex];
			if (selected && this.onQuickAction) this.onQuickAction(selected, "refine"); return;
		}
		if (matchesKey(keyData, Key.ctrlShift("w"))) {
			const selected = this.filteredTodos[this.selectedIndex];
			if (selected && this.onQuickAction) this.onQuickAction(selected, "work"); return;
		}
		this.searchInput.handleInput(keyData);
		this.applyFilter(this.searchInput.getValue());
	}

	override invalidate(): void {
		super.invalidate();
		this.updateHeader();
		this.updateHints();
		this.updateList();
	}
}

class TodoActionMenuComponent extends Container {
	private selectList: SelectList;
	private onSelectCallback: (action: TodoMenuAction) => void;
	private onCancelCallback: () => void;

	constructor(
		theme: Theme,
		todo: TodoRecord,
		onSelect: (action: TodoMenuAction) => void,
		onCancel: () => void,
	) {
		super();
		this.onSelectCallback = onSelect;
		this.onCancelCallback = onCancel;

		const closed = isTodoClosed(todo.status);
		const options: SelectItem[] = [
			{ value: "view", label: "view", description: "View todo" },
			{ value: "work", label: "work", description: "Work on todo" },
			{ value: "refine", label: "refine", description: "Refine task" },
			...(closed
				? [{ value: "reopen", label: "reopen", description: "Reopen todo" }]
				: [{ value: "close", label: "close", description: "Close todo" }]),
			...(todo.assigned_to_session
				? [{ value: "release", label: "release", description: "Release assignment" }]
				: []),
			{ value: "copyText", label: "copy text", description: "Copy title and body to clipboard" },
			{ value: "delete", label: "delete", description: "Delete todo" },
		];

		this.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		this.addChild(new Text(theme.fg("accent", theme.bold(`Actions for ${formatTodoId(todo.id)} "${getTodoTitle(todo)}"`))));
		this.selectList = new SelectList(options, options.length, {
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("dim", text),
			noMatch: (text) => theme.fg("warning", text),
		});
		this.selectList.onSelect = (item) => this.onSelectCallback(item.value as TodoMenuAction);
		this.selectList.onCancel = () => this.onCancelCallback();
		this.addChild(this.selectList);
		this.addChild(new Text(theme.fg("dim", "Enter to confirm • Esc back")));
		this.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
	}

	handleInput(keyData: string): void { this.selectList.handleInput(keyData); }
	override invalidate(): void { super.invalidate(); }
}

class TodoDeleteConfirmComponent extends Container {
	private selectList: SelectList;

	constructor(theme: Theme, message: string, onConfirm: (confirmed: boolean) => void) {
		super();
		const options: SelectItem[] = [
			{ value: "yes", label: "Yes" },
			{ value: "no", label: "No" },
		];
		this.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
		this.addChild(new Text(theme.fg("accent", message)));
		this.selectList = new SelectList(options, options.length, {
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("dim", text),
			noMatch: (text) => theme.fg("warning", text),
		});
		this.selectList.onSelect = (item) => onConfirm(item.value === "yes");
		this.selectList.onCancel = () => onConfirm(false);
		this.addChild(this.selectList);
		this.addChild(new Text(theme.fg("dim", "Enter to confirm • Esc back")));
		this.addChild(new DynamicBorder((s: string) => theme.fg("accent", s)));
	}

	handleInput(keyData: string): void { this.selectList.handleInput(keyData); }
	override invalidate(): void { super.invalidate(); }
}

class TodoDetailOverlayComponent {
	private todo: TodoRecord;
	private theme: Theme;
	private tui: TUI;
	private markdown: Markdown;
	private scrollOffset = 0;
	private viewHeight = 0;
	private totalLines = 0;
	private onAction: (action: TodoOverlayAction) => void;
	private keybindings: KeybindingMatcher;

	constructor(tui: TUI, theme: Theme, keybindings: KeybindingMatcher, todo: TodoRecord, onAction: (action: TodoOverlayAction) => void) {
		this.tui = tui;
		this.theme = theme;
		this.keybindings = keybindings;
		this.todo = todo;
		this.onAction = onAction;
		this.markdown = new Markdown(this.getMarkdownText(), 1, 0, getMarkdownTheme());
	}

	private getMarkdownText(): string {
		return this.todo.body?.trim() || "_No details yet._";
	}

	handleInput(keyData: string): void {
		const kb = this.keybindings;
		if (kb.matches(keyData, "tui.select.cancel")) { this.onAction("back"); return; }
		if (kb.matches(keyData, "tui.select.confirm")) { this.onAction("work"); return; }
		if (kb.matches(keyData, "tui.select.up")) { this.scrollBy(-1); return; }
		if (kb.matches(keyData, "tui.select.down")) { this.scrollBy(1); return; }
		if (kb.matches(keyData, "tui.select.pageUp") || matchesKey(keyData, Key.left)) { this.scrollBy(-this.viewHeight || -1); return; }
		if (kb.matches(keyData, "tui.select.pageDown") || matchesKey(keyData, Key.right)) { this.scrollBy(this.viewHeight || 1); return; }
	}

	render(width: number): string[] {
		const maxHeight = Math.max(10, Math.floor((this.tui.terminal.rows || 24) * 0.8));
		const headerLines = 3;
		const footerLines = 3;
		const borderLines = 2;
		const innerWidth = Math.max(10, width - 2);
		const contentHeight = Math.max(1, maxHeight - headerLines - footerLines - borderLines);

		const markdownLines = this.markdown.render(innerWidth);
		this.totalLines = markdownLines.length;
		this.viewHeight = contentHeight;
		const maxScroll = Math.max(0, this.totalLines - contentHeight);
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScroll));

		const visibleLines = markdownLines.slice(this.scrollOffset, this.scrollOffset + contentHeight);
		const lines: string[] = [];

		lines.push(this.buildTitleLine(innerWidth));
		lines.push(this.buildMetaLine(innerWidth));
		lines.push("");
		for (const line of visibleLines) lines.push(truncateToWidth(line, innerWidth));
		while (lines.length < headerLines + contentHeight) lines.push("");
		lines.push("");
		lines.push(this.buildActionLine(innerWidth));

		const borderColor = (text: string) => this.theme.fg("borderMuted", text);
		const top = borderColor(`┌${"─".repeat(innerWidth)}┐`);
		const bottom = borderColor(`└${"─".repeat(innerWidth)}┘`);
		const framedLines = lines.map((line) => {
			const truncated = truncateToWidth(line, innerWidth);
			const padding = Math.max(0, innerWidth - visibleWidth(truncated));
			return borderColor("│") + truncated + " ".repeat(padding) + borderColor("│");
		});
		return [top, ...framedLines, bottom].map((line) => truncateToWidth(line, width));
	}

	invalidate(): void {
		this.markdown = new Markdown(this.getMarkdownText(), 1, 0, getMarkdownTheme());
	}

	private buildTitleLine(width: number): string {
		const titleText = this.todo.title ? ` ${this.todo.title} ` : ` Todo ${formatTodoId(this.todo.id)} `;
		const titleWidth = visibleWidth(titleText);
		if (titleWidth >= width) return truncateToWidth(this.theme.fg("accent", titleText.trim()), width);
		const leftWidth = Math.max(0, Math.floor((width - titleWidth) / 2));
		const rightWidth = Math.max(0, width - titleWidth - leftWidth);
		return (
			this.theme.fg("borderMuted", "─".repeat(leftWidth)) +
			this.theme.fg("accent", titleText) +
			this.theme.fg("borderMuted", "─".repeat(rightWidth))
		);
	}

	private buildMetaLine(width: number): string {
		const status = this.todo.status || "open";
		const statusColor = isTodoClosed(status) ? "dim" : "success";
		const tagText = this.todo.tags.length ? this.todo.tags.join(", ") : "no tags";
		return truncateToWidth(
			this.theme.fg("accent", formatTodoId(this.todo.id)) +
			this.theme.fg("muted", " • ") +
			this.theme.fg(statusColor, status) +
			this.theme.fg("muted", " • ") +
			this.theme.fg("muted", tagText),
			width,
		);
	}

	private buildActionLine(width: number): string {
		const parts = [
			this.theme.fg("accent", "enter") + this.theme.fg("muted", " work on todo"),
			this.theme.fg("dim", "esc back"),
			this.theme.fg("dim", "↑/↓: move. ←/→: page."),
		];
		let line = parts.join(this.theme.fg("muted", " • "));
		if (this.totalLines > this.viewHeight) {
			const start = Math.min(this.totalLines, this.scrollOffset + 1);
			const end = Math.min(this.totalLines, this.scrollOffset + this.viewHeight);
			line += this.theme.fg("dim", ` ${start}-${end}/${this.totalLines}`);
		}
		return truncateToWidth(line, width);
	}

	private scrollBy(delta: number): void {
		const maxScroll = Math.max(0, this.totalLines - this.viewHeight);
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset + delta, maxScroll));
	}
}

function errorResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: { error: text } };
}

// ─── Tool parameters ─────────────────────────────────────────────────

const TodoParams = Type.Object({
	action: StringEnum([
		"list", "list-all", "get", "create", "update", "append", "delete", "claim", "release",
	] as const),
	id: Type.Optional(Type.String({ description: "Todo id (TODO-<hex> or raw hex)" })),
	title: Type.Optional(Type.String({ description: "Short summary shown in lists" })),
	status: Type.Optional(Type.String({ description: "Todo status" })),
	tags: Type.Optional(Type.Array(Type.String({ description: "Todo tag" }))),
	body: Type.Optional(Type.String({ description: "Long-form details (markdown). Update replaces; append adds." })),
	force: Type.Optional(Type.Boolean({ description: "Override another session's assignment" })),
});

// ─── Extension entry point ──────────────────────────────────────────

export default function todosExtension(pi: ExtensionAPI) {

	pi.on("session_start", async (_event, ctx) => {
		if (!(await isGitRepo(ctx.cwd))) return;
		const settings = await readSettings(ctx.cwd);
		await garbageCollect(ctx.cwd, settings);
	});

	pi.registerTool({
		name: "todo",
		label: "Todo",
		description:
			"Manage git-backed todos stored under refs/todos/ (list, list-all, get, create, update, append, delete, claim, release). " +
			"Title is the short summary; body is long-form markdown notes (update replaces, append adds). " +
			"Todo ids are shown as TODO-<hex>; id parameters accept TODO-<hex> or the raw hex. " +
			"Claim tasks before working on them to avoid conflicts, and close them when complete.",
		parameters: TodoParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!(await isGitRepo(ctx.cwd))) {
				return errorResult("Error: not a git repository. The todo extension requires a git repo.");
			}

			switch (params.action) {
				case "list": {
					const todos = await listTodos(ctx.cwd);
					const { assignedTodos, openTodos } = splitTodosByAssignment(todos);
					const listedTodos = [...assignedTodos, ...openTodos];
					const currentSessionId = ctx.sessionManager.getSessionId();
					return {
						content: [{ type: "text", text: serializeTodoListForAgent(listedTodos) }],
						details: { action: "list", todos: listedTodos, currentSessionId } as TodoToolDetails,
					};
				}

				case "list-all": {
					const todos = await listTodos(ctx.cwd);
					const currentSessionId = ctx.sessionManager.getSessionId();
					return {
						content: [{ type: "text", text: serializeTodoListForAgent(todos) }],
						details: { action: "list-all", todos, currentSessionId } as TodoToolDetails,
					};
				}

				case "get": {
					if (!params.id) return errorResult("Error: id required");
					const validated = validateTodoId(params.id);
					if ("error" in validated) return errorResult(validated.error);
					const todo = await getTodo(ctx.cwd, validated.id);
					if (!todo) return errorResult(`Todo ${displayTodoId(params.id)} not found`);
					return {
						content: [{ type: "text", text: serializeTodoForAgent(todo) }],
						details: { action: "get", todo } as TodoToolDetails,
					};
				}

				case "create": {
					if (!params.title) return errorResult("Error: title required");
					const result = await createTodo(ctx.cwd, {
						title: params.title, tags: params.tags, status: params.status, body: params.body,
					}, ctx);
					if ("error" in result) return errorResult(result.error);
					return {
						content: [{ type: "text", text: serializeTodoForAgent(result) }],
						details: { action: "create", todo: result } as TodoToolDetails,
					};
				}

				case "update": {
					if (!params.id) return errorResult("Error: id required");
					const validated = validateTodoId(params.id);
					if ("error" in validated) return errorResult(validated.error);
					const result = await updateTodo(ctx.cwd, validated.id, {
						title: params.title, status: params.status, tags: params.tags, body: params.body,
					}, ctx);
					if ("error" in result) return errorResult(result.error);
					return {
						content: [{ type: "text", text: serializeTodoForAgent(result) }],
						details: { action: "update", todo: result } as TodoToolDetails,
					};
				}

				case "append": {
					if (!params.id) return errorResult("Error: id required");
					const validated = validateTodoId(params.id);
					if ("error" in validated) return errorResult(validated.error);
					const result = await appendTodo(ctx.cwd, validated.id, params.body || "", ctx);
					if ("error" in result) return errorResult(result.error);
					return {
						content: [{ type: "text", text: serializeTodoForAgent(result) }],
						details: { action: "append", todo: result } as TodoToolDetails,
					};
				}

				case "delete": {
					if (!params.id) return errorResult("Error: id required");
					const validated = validateTodoId(params.id);
					if ("error" in validated) return errorResult(validated.error);
					const result = await deleteTodo(ctx.cwd, validated.id, ctx);
					if ("error" in result) return errorResult(result.error);
					return {
						content: [{ type: "text", text: serializeTodoForAgent(result) }],
						details: { action: "delete", todo: result } as TodoToolDetails,
					};
				}

				case "claim": {
					if (!params.id) return errorResult("Error: id required");
					const validated = validateTodoId(params.id);
					if ("error" in validated) return errorResult(validated.error);
					const result = await claimTodo(ctx.cwd, validated.id, ctx, Boolean(params.force));
					if ("error" in result) return errorResult(result.error);
					return {
						content: [{ type: "text", text: serializeTodoForAgent(result) }],
						details: { action: "claim", todo: result } as TodoToolDetails,
					};
				}

				case "release": {
					if (!params.id) return errorResult("Error: id required");
					const validated = validateTodoId(params.id);
					if ("error" in validated) return errorResult(validated.error);
					const result = await releaseTodo(ctx.cwd, validated.id, ctx, Boolean(params.force));
					if ("error" in result) return errorResult(result.error);
					return {
						content: [{ type: "text", text: serializeTodoForAgent(result) }],
						details: { action: "release", todo: result } as TodoToolDetails,
					};
				}

				default:
					return errorResult(`Unknown action: ${params.action}`);
			}
		},

		renderCall(args, theme) {
			const action = typeof args.action === "string" ? args.action : "";
			const id = typeof args.id === "string" ? args.id : "";
			const normalizedId = id ? normalizeTodoId(id) : "";
			const title = typeof args.title === "string" ? args.title : "";
			let text = theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", action);
			if (normalizedId) text += " " + theme.fg("accent", formatTodoId(normalizedId));
			if (title) text += " " + theme.fg("dim", `"${title}"`);
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme) {
			const details = result.details as TodoToolDetails | undefined;
			if (isPartial) return new Text(theme.fg("warning", "Processing..."), 0, 0);
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}

			if ("error" in details && details.error) {
				return new Text(theme.fg("error", `Error: ${details.error}`), 0, 0);
			}

			if (details.action === "list" || details.action === "list-all") {
				let text = renderTodoList(theme, details.todos, expanded, details.currentSessionId);
				if (!expanded) {
					const { closedTodos } = splitTodosByAssignment(details.todos);
					if (closedTodos.length) text = appendExpandHint(theme, text);
				}
				return new Text(text, 0, 0);
			}

			if (!("todo" in details) || !details.todo) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}

			let text = renderTodoDetail(theme, details.todo, expanded);
			const actionLabel =
				details.action === "create" ? "Created"
				: details.action === "update" ? "Updated"
				: details.action === "append" ? "Appended to"
				: details.action === "delete" ? "Deleted"
				: details.action === "claim" ? "Claimed"
				: details.action === "release" ? "Released"
				: null;
			if (actionLabel) {
				const lines = text.split("\n");
				lines[0] = theme.fg("success", "✓ ") + theme.fg("muted", `${actionLabel} `) + lines[0];
				text = lines.join("\n");
			}
			if (!expanded) text = appendExpandHint(theme, text);
			return new Text(text, 0, 0);
		},
	});

	// ─── /todos command ──────────────────────────────────────────────

	pi.registerCommand("todos", {
		description: "List and manage git-backed todos",
		getArgumentCompletions: (_argumentPrefix: string) => {
			// Completions require sync git calls which we avoid; the TUI selector handles search instead
			return null;
		},
		handler: async (args, ctx) => {
			if (!(await isGitRepo(ctx.cwd))) {
				console.log("Error: not a git repository. The todo extension requires a git repo.");
				return;
			}

			const todos = await listTodos(ctx.cwd);
			const currentSessionId = ctx.sessionManager.getSessionId();
			const searchTerm = (args ?? "").trim();

			if (!ctx.hasUI) {
				console.log(formatTodoList(todos));
				return;
			}

			let nextPrompt: string | null = null;
			let rootTui: TUI | null = null;

			await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
				rootTui = tui;
				let selector: TodoSelectorComponent | null = null;
				let actionMenu: TodoActionMenuComponent | null = null;
				let deleteConfirm: TodoDeleteConfirmComponent | null = null;
				let activeComponent: {
					render: (width: number) => string[];
					invalidate: () => void;
					handleInput?: (data: string) => void;
					focused?: boolean;
				} | null = null;
				let wrapperFocused = false;

				const setActiveComponent = (component: typeof activeComponent) => {
					if (activeComponent && "focused" in activeComponent) activeComponent.focused = false;
					activeComponent = component;
					if (activeComponent && "focused" in activeComponent) activeComponent.focused = wrapperFocused;
					tui.requestRender();
				};

				const copyTodoTextToClipboard = (record: TodoRecord) => {
					const title = record.title || "(untitled)";
					const body = record.body?.trim() || "";
					const text = body ? `# ${title}\n\n${body}` : `# ${title}`;
					try {
						copyToClipboard(text);
						ctx.ui.notify("Copied todo text to clipboard", "info");
					} catch (error) {
						ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
					}
				};

				const resolveTodoRecord = async (todo: TodoFrontMatter): Promise<TodoRecord | null> => {
					const record = await getTodo(ctx.cwd, todo.id);
					if (!record) {
						ctx.ui.notify(`Todo ${formatTodoId(todo.id)} not found`, "error");
						return null;
					}
					return record;
				};

				const openTodoOverlay = async (record: TodoRecord): Promise<TodoOverlayAction> => {
					const action = await ctx.ui.custom<TodoOverlayAction>(
						(overlayTui, overlayTheme, overlayKeybindings, overlayDone) =>
							new TodoDetailOverlayComponent(overlayTui, overlayTheme, overlayKeybindings, record, overlayDone),
						{ overlay: true, overlayOptions: { width: "80%", maxHeight: "80%", anchor: "center" } },
					);
					return action ?? "back";
				};

				const applyTodoAction = async (record: TodoRecord, action: TodoMenuAction): Promise<"stay" | "exit"> => {
					if (action === "refine") {
						nextPrompt = buildRefinePrompt(record.id, record.title || "(untitled)");
						done(); return "exit";
					}
					if (action === "work") {
						nextPrompt = `work on todo ${formatTodoId(record.id)} "${record.title || "(untitled)"}"`;
						done(); return "exit";
					}
					if (action === "view") return "stay";
					if (action === "copyText") { copyTodoTextToClipboard(record); return "stay"; }
					if (action === "release") {
						const result = await releaseTodo(ctx.cwd, record.id, ctx, true);
						if ("error" in result) { ctx.ui.notify(result.error, "error"); return "stay"; }
						selector?.setTodos(await listTodos(ctx.cwd));
						ctx.ui.notify(`Released todo ${formatTodoId(record.id)}`, "info");
						return "stay";
					}
					if (action === "delete") {
						const result = await deleteTodo(ctx.cwd, record.id, ctx);
						if ("error" in result) { ctx.ui.notify(result.error, "error"); return "stay"; }
						selector?.setTodos(await listTodos(ctx.cwd));
						ctx.ui.notify(`Deleted todo ${formatTodoId(record.id)}`, "info");
						return "stay";
					}
					// close / reopen
					const nextStatus = action === "close" ? "closed" : "open";
					const result = await updateTodo(ctx.cwd, record.id, { status: nextStatus }, ctx);
					if ("error" in result) { ctx.ui.notify(result.error, "error"); return "stay"; }
					selector?.setTodos(await listTodos(ctx.cwd));
					ctx.ui.notify(`${action === "close" ? "Closed" : "Reopened"} todo ${formatTodoId(record.id)}`, "info");
					return "stay";
				};

				const handleActionSelection = async (record: TodoRecord, action: TodoMenuAction) => {
					if (action === "view") {
						const overlayAction = await openTodoOverlay(record);
						if (overlayAction === "work") { await applyTodoAction(record, "work"); return; }
						if (actionMenu) setActiveComponent(actionMenu);
						return;
					}
					if (action === "delete") {
						const message = `Delete todo ${formatTodoId(record.id)}? This cannot be undone.`;
						deleteConfirm = new TodoDeleteConfirmComponent(theme, message, (confirmed) => {
							if (!confirmed) { setActiveComponent(actionMenu); return; }
							void (async () => {
								await applyTodoAction(record, "delete");
								setActiveComponent(selector);
							})();
						});
						setActiveComponent(deleteConfirm);
						return;
					}
					const result = await applyTodoAction(record, action);
					if (result === "stay") setActiveComponent(selector);
				};

				const showActionMenu = async (todo: TodoFrontMatter | TodoRecord) => {
					const record = "body" in todo ? todo : await resolveTodoRecord(todo);
					if (!record) return;
					actionMenu = new TodoActionMenuComponent(theme, record,
						(action) => { void handleActionSelection(record, action); },
						() => { setActiveComponent(selector); },
					);
					setActiveComponent(actionMenu);
				};

				selector = new TodoSelectorComponent(
					tui, theme, keybindings, todos,
					(todo) => { void showActionMenu(todo); },
					() => done(),
					searchTerm || undefined,
					currentSessionId,
					(todo, action) => {
						const title = todo.title || "(untitled)";
						nextPrompt = action === "refine"
							? buildRefinePrompt(todo.id, title)
							: `work on todo ${formatTodoId(todo.id)} "${title}"`;
						done();
					},
				);
				setActiveComponent(selector);

				return {
					get focused() { return wrapperFocused; },
					set focused(value: boolean) {
						wrapperFocused = value;
						if (activeComponent && "focused" in activeComponent) activeComponent.focused = value;
					},
					render(width: number) { return activeComponent ? activeComponent.render(width) : []; },
					invalidate() { activeComponent?.invalidate(); },
					handleInput(data: string) { activeComponent?.handleInput?.(data); },
				};
			});

			if (nextPrompt) {
				ctx.ui.setEditorText(nextPrompt);
				rootTui?.requestRender();
			}
		},
	});
}
