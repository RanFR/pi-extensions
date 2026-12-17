/**
 * Read-only command check for plan mode.
 *
 * A command line is allowed when every command in it is read-only. "Every command" is
 * the point: `git status && git clean -fd` is two commands, and so are
 * `echo $(git clean -fd)`, `ls | xargs git clean` and `cat f && sed -i s/a/b/ f`. The
 * line is cut into its commands first — at `;`, `&&`, `||`, `|`, newlines, parentheses and
 * inside command, process and arithmetic substitutions (bash runs the command substitutions
 * an arithmetic expansion contains), with quotes respected — and then each command
 * has to pass on its own:
 *
 * - its first word names a command that only reads. That is an allowlist, not a denylist
 *   of scary words: `grep "error code"` and `cat src/touch/x.ts` say "code" and "touch"
 *   and stay allowed, while `python3 x.py` is refused whatever it would do.
 * - nothing is written: an output redirection may only go to /dev/null or duplicate a file
 *   descriptor, and commands that can write through an option are checked for those
 *   options (`find -delete`, `sort -o`, `sed -i`, `git branch <name>`, `curl -o`, ...).
 * - a script or a program is given on the command line, where it can be read: one that comes
 *   from a file is refused (`awk -f`, `sed -f`).
 *
 * This is a guardrail against a model that tries to change things while it explores, not
 * a sandbox: awk, sed and PowerShell script blocks are judged by heuristics, and a GET
 * request can carry data in its URL.
 *
 * @module
 */

export type Shell = "bash" | "powershell";

/** A word of the command line; `quoted` when a quote or a substitution contributed to it. */
type Word = { kind: "word"; text: string; quoted: boolean };
/** An operator between words: a separator, a redirection or a parenthesis. */
type Operator = { kind: "op"; text: string };
type Part = Word | Operator;

/** Stands where a command or process substitution was; that text is checked on its own. */
const SUBSTITUTION = "\u0000substituted";
/** Commands nested through substitutions and wrappers beyond this depth are refused. */
const MAX_DEPTH = 12;

// ---------------------------------------------------------------------------
// Scanning a line into words and operators
// ---------------------------------------------------------------------------

/** Index of the closing quote for the quote at `start`, honoring escapes in double quotes. */
function endOfQuote(text: string, start: number, escapeChar: string): number {
	const quote = text[start];
	for (let i = start + 1; i < text.length; i++) {
		if (quote === '"' && text[i] === escapeChar && i + 1 < text.length) i++;
		else if (text[i] === quote) return i;
	}
	return text.length;
}

/** Index of the `)` closing the `(` at `open`, skipping quoted spans and nested pairs; -1 when unbalanced. */
function matchingParen(text: string, open: number, escapeChar: string): number {
	let depth = 0;
	for (let i = open; i < text.length; i++) {
		if (text[i] === "'" || text[i] === '"') {
			i = endOfQuote(text, i, escapeChar);
			continue;
		}
		if (text[i] === "(") depth++;
		else if (text[i] === ")" && --depth === 0) return i;
	}
	return -1;
}

/** The operator starting at `start`, longest match first; undefined for anything else. */
function operatorAt(text: string, start: number): string | undefined {
	return /^(?:[0-9]*>&[0-9]+|[0-9]*<&[0-9]+|&>>|[0-9]*>>|&>|[0-9]*>|[0-9]*<<<|[0-9]*<<|<>|[0-9]*<|&&|\|\||;;|;|\(|\)|&|\|)/.exec(
		text.slice(start),
	)?.[0];
}

/** Whether an operator is a redirection. */
function isRedirection(operator: string): boolean {
	return /^[0-9*&<>]/.test(operator);
}

/** What a redirection does to what it points at. */
function redirectionKind(operator: string): "output" | "input" | "duplicate" {
	if (/^[0-9]*>&[0-9]+$/.test(operator) || /^[0-9]*<&[0-9]+$/.test(operator)) return "duplicate";
	if (/^[0-9]*<<<$/.test(operator) || /^[0-9]*<<$/.test(operator) || /^[0-9]*<$/.test(operator)) return "input";
	return "output"; // `<>` opens for writing too
}

/**
 * Splits `text` into words and operators. Every command or process substitution is
 * checked where it is met and leaves a word in its place, so that quotes inside it and
 * the operators of its own line cannot be mistaken for the surrounding line's.
 */
function scan(text: string, shell: Shell, problems: string[], depth: number): Part[] {
	const parts: Part[] = [];
	let word = "";
	let quoted = false;
	const flush = () => {
		if (word !== "") parts.push({ kind: "word", text: word, quoted });
		word = "";
		quoted = false;
	};
	const add = (piece: string, isQuoted: boolean) => {
		word += piece;
		quoted = quoted || isQuoted;
	};
	/** Checks a nested command and leaves a word for it. Returns the index to continue from. */
	const substitute = (inner: string, end: number): number => {
		if (depth < MAX_DEPTH) checkCommand(inner, shell, problems, depth + 1);
		else problems.push("commands nested too deeply");
		add(SUBSTITUTION, true);
		return end;
	};
	const escapeChar = shell === "bash" ? "\\" : "`";

	let i = 0;
	while (i < text.length) {
		const c = text[i]!;
		if (c === " " || c === "\t" || c === "\r") {
			flush();
			i++;
			continue;
		}
		if (c === "\n") {
			// A newline separates commands, unless it continues a line that ends in an operator.
			const previous = parts.at(-1);
			if (previous?.kind === "op" && /^(;|&|&&|\||\|\||\(|\))$/.test(previous.text)) i++;
			else {
				flush();
				parts.push({ kind: "op", text: ";" });
				i++;
			}
			continue;
		}
		if (c === escapeChar) {
			if (shell === "bash" && text[i + 1] === "\n")
				i += 2; // line continuation
			else if (i + 1 < text.length) {
				add(text[i + 1]!, true);
				i += 2;
			} else i++;
			continue;
		}
		if (c === "'") {
			const end = endOfQuote(text, i, escapeChar);
			add(text.slice(i + 1, end), true);
			i = end + 1;
			continue;
		}
		if (c === '"') {
			const end = endOfQuote(text, i, escapeChar);
			const body = text.slice(i + 1, end);
			if (shell === "bash" && /\$\(|`/.test(body)) {
				// Substitutions are active inside double quotes: scan the body like a line of its own.
				for (const part of scan(body, shell, problems, depth)) {
					if (part.kind === "word") add(part.text, true);
					else add(" ", true);
				}
			} else add(body, true);
			if (end >= text.length) problems.push("unterminated double quote");
			i = end + 1;
			continue;
		}
		if (shell === "bash" && c === "#" && word === "") {
			const end = text.indexOf("\n", i);
			i = end === -1 ? text.length : end;
			continue;
		}
		if (shell === "bash" && c === "$" && text[i + 1] === "(") {
			if (text[i + 2] === "(") {
				// Arithmetic expansion runs no command of its own, but bash expands the command
				// substitutions it contains (`echo $(( $(rm -rf x) + 1 ))` runs rm): scan what is
				// inside, which checks each of them and judges nothing else.
				const close = matchingParen(text, i + 1, escapeChar);
				const end = close === -1 ? text.length : text[close + 1] === ")" ? close + 2 : close + 1;
				scan(text.slice(i + 3, close === -1 ? text.length : close), shell, problems, depth);
				add(text.slice(i, end), true);
				i = end;
				continue;
			}
			const close = matchingParen(text, i + 1, escapeChar);
			i = substitute(text.slice(i + 2, close === -1 ? text.length : close), close === -1 ? text.length : close + 1);
			continue;
		}
		if (shell === "bash" && c === "`") {
			const close = text.indexOf("`", i + 1);
			i = substitute(text.slice(i + 1, close === -1 ? text.length : close), close === -1 ? text.length : close + 1);
			continue;
		}
		if (shell === "bash" && (c === "<" || c === ">") && text[i + 1] === "(") {
			const close = matchingParen(text, i + 1, escapeChar);
			i = substitute(text.slice(i + 2, close === -1 ? text.length : close), close === -1 ? text.length : close + 1);
			continue;
		}
		const operator = (/^[0-9]/.test(c) && word !== "") || (shell === "powershell" && (c === "(" || c === ")")) ? undefined : operatorAt(text, i);
		if (operator !== undefined) {
			flush();
			parts.push({ kind: "op", text: operator });
			i += operator.length;
			continue;
		}
		add(c, false);
		i++;
	}
	flush();
	return parts;
}

// ---------------------------------------------------------------------------
// The allowlists
// ---------------------------------------------------------------------------

/** Commands that read and cannot write unless an option says so (see {@link UNSAFE_OPTIONS}). */
const READ_ONLY = new Set([
	"ack",
	"ag",
	"awk",
	"basename",
	"base64",
	"bat",
	"bun",
	"cal",
	"cat",
	"cksum",
	"cmp",
	"column",
	"curl",
	"cut",
	"date",
	"deno",
	"df",
	"diff",
	"dir",
	"dirname",
	"du",
	"echo",
	"egrep",
	"eza",
	"fd",
	"fgrep",
	"file",
	"find",
	"free",
	"gawk",
	"git",
	"grep",
	"head",
	"hexdump",
	"hostname",
	"id",
	"jq",
	"lscpu",
	"lsblk",
	"lspci",
	"ls",
	"lsusb",
	"mawk",
	"md5sum",
	"mount",
	"node",
	"npm",
	"nproc",
	"od",
	"pnpm",
	"printenv",
	"printf",
	"ps",
	"pwd",
	"python",
	"python3",
	"readlink",
	"realpath",
	"rev",
	"rg",
	"sed",
	"seq",
	"sha1sum",
	"sha256sum",
	"sha512sum",
	"sort",
	"ss",
	"stat",
	"strings",
	"tac",
	"tail",
	"test",
	"tree",
	"tr",
	"type",
	"uname",
	"uniq",
	"uptime",
	"wc",
	"wget",
	"whereis",
	"which",
	"whoami",
	"xxd",
	"yarn",
	"[",
	// Shell builtins that change nothing beyond the shell they run in.
	":",
	"cd",
	"false",
	"popd",
	"pushd",
	"true",
]);

/** Commands that only run the command named after them; that command is checked instead. */
const WRAPPERS = new Set(["command", "env", "exec", "nice", "nohup", "set", "shift", "stdbuf", "time", "timeout", "unset", "xargs", "export"]);

/** Variables through which an assignment could make a read-only command run something else. */
const UNSAFE_ASSIGNMENTS = new Set([
	"BASH_ENV",
	"BASHOPTS",
	"DYLD_INSERT_LIBRARIES",
	"EDITOR",
	"ENV",
	"GIT_CONFIG",
	"GIT_CONFIG_COUNT",
	"GIT_DIR",
	"GIT_EDITOR",
	"GIT_EXTERNAL_DIFF",
	"GIT_INDEX_FILE",
	"GIT_PAGER",
	"GIT_SSH",
	"GIT_SSH_COMMAND",
	"GIT_WORK_TREE",
	"IFS",
	"LD_LIBRARY_PATH",
	"LD_PRELOAD",
	"LESS",
	"NODE_OPTIONS",
	"PAGER",
	"PATH",
	"PERL5OPT",
	"PROMPT_COMMAND",
	"PS4",
	"PYTHONPATH",
	"PYTHONSTARTUP",
	"RUBYOPT",
	"SHELLOPTS",
	"VISUAL",
]);

/** git subcommands that read. */
const GIT_READ_SUBCOMMANDS = new Set([
	"annotate",
	"blame",
	"branch",
	"config",
	"cat-file",
	"check-attr",
	"check-ignore",
	"check-ref-format",
	"count-objects",
	"describe",
	"diff",
	"diff-tree",
	"for-each-ref",
	"grep",
	"hash-object",
	"log",
	"ls-files",
	"ls-remote",
	"ls-tree",
	"merge-base",
	"name-rev",
	"reflog",
	"remote",
	"rev-list",
	"rev-parse",
	"show",
	"show-ref",
	"shortlog",
	"stash",
	"status",
	"tag",
	"var",
	"verify-pack",
	"verify-tag",
	"version",
	"worktree",
]);

/** Package manager subcommands that read. */
const PACKAGE_READ_SUBCOMMANDS: Record<string, Set<string>> = {
	npm: new Set(["audit", "bin", "help", "info", "list", "ls", "outdated", "ping", "prefix", "root", "search", "show", "view"]),
	pnpm: new Set(["list", "ls", "outdated", "view", "why"]),
	yarn: new Set(["audit", "info", "list", "why"]),
};

/**
 * Options through which a read-only command writes or sends something. Matched against
 * each argument as a prefix, so `-o out`, `-oout` and `--output=out` are all caught.
 */
const UNSAFE_OPTIONS: Record<string, RegExp> = {
	date: /^(-s|--set)/,
	find: /^-(delete|exec|execdir|ok|okdir|fls|fprintf0?|fprint0?)$/,
	fd: /^(-x|-X|--exec|--exec-batch)$/,
	rg: /^--pre/,
	sed: /^(-i|--in-place)/,
	sort: /^(-o|--output)/,
};

/** git options that write a file or run a program. (`-p` is a patch, not the pager.) */
const GIT_UNSAFE_OPTION = /^(--output(=|$)|--open-files-in-pager|--upload-pack|--exec(=|$)|--ext-diff$|--config-env|-O|-c$|--exec-path|-h$|--help)/;

/** git subcommands that read only in one form, and the options that form it. */
const GIT_READING_FORM: Record<string, { matches: RegExp; options: string }> = {
	config: { matches: /^(--get|--get-all|--get-regexp|--get-url|--list|-l$|--name-only)/, options: "--get, --get-regexp or --list" },
	reflog: { matches: /^(|show)$/, options: "show" },
	stash: { matches: /^(list|show)$/, options: "list or show" },
	worktree: { matches: /^list$/, options: "list" },
};

/** PowerShell cmdlets and aliases that read. A cmdlet named Get-… reads by convention. */
const POWERSHELL_READ = new Set([
	"cat",
	"compare-object",
	"convertfrom-csv",
	"convertfrom-json",
	"convertto-csv",
	"convertto-json",
	"dir",
	"foreach",
	"foreach-object",
	"format-custom",
	"format-list",
	"format-table",
	"format-wide",
	"ft",
	"fw",
	"gci",
	"gcm",
	"gcs",
	"gdr",
	"get-content",
	"get-childitem",
	"get-item",
	"get-itemproperty",
	"get-location",
	"get-member",
	"get-random",
	"get-date",
	"get-process",
	"get-service",
	"get-command",
	"get-help",
	"get-history",
	"get-alias",
	"gi",
	"gl",
	"gm",
	"gp",
	"gps",
	"group",
	"group-object",
	"gv",
	"import-csv",
	"join-path",
	"join-string",
	"ls",
	"measure",
	"measure-object",
	"out-null",
	"out-string",
	"resolve-path",
	"select",
	"select-object",
	"select-string",
	"sls",
	"sort",
	"sort-object",
	"split",
	"split-path",
	"test-path",
	"type",
	"where",
	"where-object",
	"write-host",
	"write-output",
]);

/** PowerShell verbs that change something. No command carrying one of them is read-only. */
const POWERSHELL_WRITE_VERB =
	/^(remove|set|new|add|clear|move|copy|rename|invoke|start|stop|restart|export|import|install|uninstall|update|register|unregister|compress|expand|mount|dismount|lock|unlock|suspend|resume|disable|enable|grant|revoke|reset|resize|save|send|publish|protect|unprotect|redo|undo|search)-|^(iex|out-file|tee-object|read-host|exit|exit-pssession)/i;

/** Methods that only read or transform the object they are called on. */
const POWERSHELL_READ_METHODS = new Set([
	"compareto",
	"contains",
	"endswith",
	"gettype",
	"indexof",
	"join",
	"padleft",
	"padright",
	"replace",
	"split",
	"startswith",
	"substring",
	"toboolean",
	"tochar",
	"todatetime",
	"todouble",
	"toguid",
	"tohashcode",
	"toint",
	"toint16",
	"toint32",
	"adddays",
	"addhours",
	"addminutes",
	"addmonths",
	"addseconds",
	"addyears",
	"toint64",
	"tolist",
	"tolower",
	"tolowerinvariant",
	"tostring",
	"totype",
	"toupper",
	"toupperinvariant",
	"trim",
	"trimend",
	"trimstart",
]);

/** The command name behind a word: `/usr/bin/git` is `git`; anything else with a slash is not a name. */
function commandName(word: string): string | undefined {
	if (word.includes("/")) return /^(\/usr)?\/bin\/[a-zA-Z0-9_.-]+$/.test(word) ? word.slice(word.lastIndexOf("/") + 1) : undefined;
	return word === "" ? undefined : word;
}

// ---------------------------------------------------------------------------
// Checking one command
// ---------------------------------------------------------------------------

/** Why the redirection at `parts[at]` is not read-only. Returns the index just past it. */
function checkRedirection(parts: Part[], at: number, shell: Shell, problems: string[]): number {
	const operator = parts[at]!;
	if (operator.kind !== "op") return at + 1;
	const target = parts[at + 1];
	const targetIsWord = target?.kind === "word";
	const kind = redirectionKind(operator.text);
	if (kind === "output" && !(shell === "bash" && targetIsWord && target.text === "/dev/null")) {
		problems.push(`writes through the redirection ${operator.text}`);
	}
	return targetIsWord ? at + 2 : at + 1;
}

/** Why the git invocation `args` is not read-only. */
function gitProblems(args: string[]): string[] {
	const problems: string[] = [];
	let i = 0;
	// Global options: where to run, and nothing that could run or configure something.
	while (args[i]?.startsWith("-")) {
		if (args[i] === "-C") i += 2;
		else if (args[i] === "--no-pager" || args[i] === "--no-optional-locks" || args[i] === "--no-replace-objects") i++;
		else return [`git ${args[i]}: not a reading option`];
	}
	const subcommand = args[i];
	if (!subcommand || !GIT_READ_SUBCOMMANDS.has(subcommand)) return [`git ${subcommand ?? ""}: not a reading subcommand`.trim()];

	const rest = args.slice(i + 1);
	if (rest.some((arg) => GIT_UNSAFE_OPTION.test(arg))) problems.push(`git ${subcommand} with an option that writes or runs`);
	const readingForm = GIT_READING_FORM[subcommand];
	if (readingForm && !readingForm.matches.test(rest[0] ?? "")) {
		problems.push(`git ${subcommand}${rest[0] ? ` ${rest[0]}` : ""}: reads only with ${readingForm.options}`);
	}
	if (subcommand === "config" && rest.some((arg) => /^(--unset|--add|--replace-all|--edit|-e$|--rename-section|--remove-section)/.test(arg))) {
		problems.push("git config with an option that sets or removes");
	}
	const flags = rest.filter((arg) => arg.startsWith("-"));
	const names = rest.filter((arg) => !arg.startsWith("-"));
	const listsOnly = flags.some((flag) => flag === "-l" || flag === "--list");
	if (subcommand === "branch") {
		if (
			flags.some((flag) => /^(-[dDmMfFcC](=|$)|--delete|--move|--copy|--force|--set-upstream|--unset-upstream|--edit-description)/.test(flag))
		) {
			problems.push("git branch with a flag that creates, renames, copies or deletes");
		} else if (names.length > 0 && !listsOnly) {
			problems.push("git branch with a branch name: creates, renames or deletes");
		}
	}
	if (subcommand === "remote" && names.length > 0 && rest[0] !== "show" && rest[0] !== "get-url") {
		problems.push(`git remote ${rest[0]}: adds, removes or renames`);
	}
	if (subcommand === "tag" && names.length > 0 && !listsOnly) problems.push("git tag with a name: creates a tag");
	if (subcommand === "hash-object" && rest.includes("-w")) problems.push("git hash-object -w writes to the object store");
	if (subcommand === "cat-file" && rest.includes("--filters")) problems.push("git cat-file --filters runs filters");
	return problems;
}

/** Why the sed scripts in `args` write a file or run a command. */
function sedProblems(args: string[]): string[] {
	const problems: string[] = [];
	if (!args.includes("-n") && !args.includes("--quiet") && !args.includes("--silent")) problems.push("sed without -n prints, and may do more");
	const scripts: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		// The script comes from a file, and nothing of it can be read here: awk -f is refused for
		// the same reason. Matched before the other options, `-f` in a cluster with them included.
		if (arg === "-f" || arg.startsWith("--file") || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg)) {
			return [`sed ${arg}: the script comes from a file, which cannot be checked`];
		}
		if (arg === "-e" || arg === "--expression") scripts.push(args[++i] ?? "");
		else if (arg.startsWith("-")) continue;
		else if (scripts.length === 0) scripts.push(arg);
	}
	for (const script of scripts) {
		let i = 0;
		while (i < script.length) {
			const c = script[i];
			if (c === " " || c === "\t" || c === ";" || c === "{" || c === "}" || c === "\n") {
				i++;
				continue;
			}
			if (c === "#") {
				while (i < script.length && script[i] !== "\n") i++;
				continue;
			}
			// Addresses: line numbers, `$`, `/…/`, `\c…c`, `+N`, two of them around `,` or `~`.
			for (let address = 0; address < 2; address++) {
				while (script[i] === " " || script[i] === "\t") i++;
				if (/[0-9$]/.test(script[i] ?? "")) while (/[0-9$]/.test(script[i] ?? "")) i++;
				else if (script[i] === "/" || script[i] === "\\") {
					const delimiter = script[i] === "/" ? "/" : script[i + 1];
					i += delimiter === "/" ? 1 : 2;
					while (i < script.length && script[i] !== delimiter) i += script[i] === "\\" ? 2 : 1;
					i++;
				} else break;
				while (script[i] === " " || script[i] === "\t") i++;
				if (script[i] === "," || script[i] === "~") i++;
				else break;
			}
			while (script[i] === "!") i++;
			const command = script[i];
			if (command === undefined) break;
			if ("wWeE".includes(command)) problems.push(`sed command "${command}" writes a file or runs a command`);
			if (command === "s") {
				// Flags follow the third delimiter; `w` names a file to write, `e` runs the result.
				const delimiter = script[i + 1];
				let j = i + 2;
				for (let seen = 0; seen < 2 && j < script.length; j++) {
					if (script[j] === "\\") j++;
					else if (script[j] === delimiter) seen++;
				}
				if (/[we]/.test((script.slice(j).match(/^[a-zA-Z0-9]*/) ?? [""])[0])) problems.push('sed "s" with a flag that writes or runs');
				while (j < script.length && script[j] !== ";" && script[j] !== "\n") j++;
				i = j;
				continue;
			}
			i++;
		}
	}
	return problems;
}

/** Why the awk invocation `args` writes a file or runs a command. */
function awkProblems(args: string[]): string[] {
	const programs: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		// -v assigns a variable and -F sets the field separator, each with its value attached or next.
		if (arg === "-v" || arg === "-F") i++;
		else if (/^-[vF]/.test(arg)) continue;
		else if (arg.startsWith("-")) return [`awk ${arg}: not a reading option (a program comes from -f)`];
		else programs.push(arg);
	}
	const [program] = programs;
	if (!program) return ["awk without a program"];
	if (/\bsystem\s*\(|\|\s*getline|getline[^;\n]*\|/.test(program)) return ["awk program that runs a command"];
	if (/print[f]?\s*(\([^)]*\))?\s*(>>|>)/.test(program) || /print[f]?[^;\n]*\|\s*[^0-9]/.test(program)) {
		return ["awk program that writes a file or pipes into a command"];
	}
	return [];
}

/** Why the curl invocation `args` sends something or writes a file. */
function curlProblems(args: string[]): string[] {
	const unsafe = args.find((arg) =>
		/^(--config|--cookie-jar|--data|--dump-header|--form|--get|--json|--libcurl|--output(?!-)|--remote-header-name|--remote-name|--request|--trace|--upload-file|-K|-X|-d|-F|-G|-J|-o|-O|-T|-c|-D)(=|$|.)/.test(
			arg,
		),
	);
	return unsafe ? [`curl ${unsafe}: sends something or writes a file`] : [];
}

/** Why the wget invocation `args` writes a file or sends something. */
function wgetProblems(args: string[]): string[] {
	const toStdout =
		args.some((arg, i) => (arg === "-O" || arg === "--output-document") && args[i + 1] === "-") ||
		args.includes("-O-") ||
		args.includes("--output-document=-");
	if (!toStdout) return ["wget writes what it downloads to a file"];
	if (args.some((arg) => /^(--post-|--body-|--method|-i$|--input-file)/.test(arg))) return ["wget with an option that sends something"];
	return [];
}

/** Why `name args` is not read-only; empty when it is. */
function commandProblems(name: string, args: string[], shell: Shell): string[] {
	const problems: string[] = [];
	const unsafeOption = UNSAFE_OPTIONS[name];
	if (unsafeOption) {
		const option = args.find((arg) => unsafeOption.test(arg));
		if (option) problems.push(`${name} ${option}: writes a file or runs something`);
	}
	if (name === "git") problems.push(...gitProblems(args));
	if (name === "sed" && !problems.some((p) => p.startsWith("sed "))) problems.push(...sedProblems(args));
	if (name === "awk" || name === "gawk" || name === "mawk") problems.push(...awkProblems(args));
	if (name === "curl") problems.push(...curlProblems(args));
	if (name === "wget") problems.push(...wgetProblems(args));
	const packageSubcommands = PACKAGE_READ_SUBCOMMANDS[name];
	if (packageSubcommands) {
		const subcommand = args[0];
		if (!subcommand || !packageSubcommands.has(subcommand)) problems.push(`${name} ${subcommand ?? ""}: not a reading subcommand`.trim());
		if (name === "npm" && args.some((arg) => /^fix/.test(arg))) problems.push("npm … fix: changes the project");
	}
	if (name === "mount" && args.some((arg) => !/^(-l|--show-labels|-f|--fake|-v|--version|--help)$/.test(arg))) problems.push("mount with a target");
	if ((name === "node" || name === "python" || name === "python3" || name === "deno" || name === "bun") && !args.length) {
		problems.push(`${name} without --version starts a REPL`);
	}
	if (
		(name === "node" || name === "python" || name === "python3" || name === "deno" || name === "bun") &&
		args.some((arg) => !/^(-v|-V|--version|version|-h|--help)$/.test(arg))
	) {
		problems.push(`${name} with more than a version request`);
	}
	if (shell === "powershell") problems.push(...powerShellProblems(args));
	return problems;
}

/** Why a PowerShell command's arguments change something. */
function powerShellProblems(args: string[]): string[] {
	const problems: string[] = [];
	for (const arg of args) {
		if (POWERSHELL_WRITE_VERB.test(arg)) problems.push(`${arg}: changes something`);
		if (arg.includes("]::")) problems.push(`${arg}: calls a .NET method`);
		for (const call of arg.matchAll(/\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
			if (!POWERSHELL_READ_METHODS.has((call[1] ?? "").toLowerCase())) problems.push(`.${call[1]}(): a method that may change something`);
		}
	}
	return problems;
}

/** Why the one command in `parts` is not read-only. */
function segmentProblems(parts: Part[], shell: Shell, problems: string[], depth: number): void {
	let i = 0;
	// Redirections, and in bash variable assignments, may lead; neither runs anything.
	while (i < parts.length) {
		const part = parts[i]!;
		if (part.kind === "word" && shell === "bash" && !part.quoted && /^[A-Za-z_][A-Za-z0-9_]*=/.test(part.text)) {
			const name = part.text.slice(0, part.text.indexOf("="));
			if (UNSAFE_ASSIGNMENTS.has(name)) problems.push(`assignment to ${name} could change what a command runs`);
			i++;
			continue;
		}
		if (part.kind === "op" && isRedirection(part.text)) {
			i = checkRedirection(parts, i, shell, problems);
			continue;
		}
		break;
	}
	const head = parts[i];
	if (!head) return; // nothing runs
	if (head.kind !== "word") {
		problems.push(`a command that is only "${head.text}"`);
		return;
	}
	// A PowerShell assignment: `$x = <expression or command>`; the right side is what runs.
	if (shell === "powershell" && head.text.startsWith("$") && parts[i + 1]?.kind === "word" && parts[i + 1]!.text === "=") {
		segmentProblems(parts.slice(i + 2), shell, problems, depth);
		return;
	}
	const args: string[] = [];
	for (let k = i + 1; k < parts.length; k++) {
		const part = parts[k]!;
		if (part.kind === "op" && isRedirection(part.text)) k = checkRedirection(parts, k, shell, problems) - 1;
		else if (part.kind === "op") problems.push(`"${part.text}" inside a command`);
		else args.push(part.text);
	}
	const name = commandName(head.text);
	if (name === undefined) {
		problems.push(`${head.text}: not a command by name`);
		return;
	}
	if (shell === "bash" && WRAPPERS.has(name)) {
		// The wrapper's own options and assignments lead; then comes the command it runs.
		let k = i + 1;
		while (parts[k]?.kind === "word" && (parts[k]!.text.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[k]!.text))) {
			const assignment = parts[k]!.text;
			if (!assignment.startsWith("-") && UNSAFE_ASSIGNMENTS.has(assignment.slice(0, assignment.indexOf("=")))) {
				problems.push(`assignment to ${assignment.slice(0, assignment.indexOf("="))} could change what a command runs`);
			}
			k++;
		}
		if (name === "timeout" && parts[k]?.kind === "word" && /^[0-9]+(\.[0-9]+)?[smhd]?$/.test(parts[k]!.text)) k++;
		if (k < parts.length) {
			if (depth >= MAX_DEPTH) problems.push("commands nested too deeply");
			else segmentProblems(parts.slice(k), shell, problems, depth + 1);
		}
		return;
	}
	const allowed =
		shell === "powershell" ? POWERSHELL_READ.has(name.toLowerCase()) || /^get-[a-z-]+$/.test(name.toLowerCase()) : READ_ONLY.has(name);
	if (!allowed) {
		problems.push(`${name}: not a read-only command`);
		return;
	}
	problems.push(...commandProblems(name, args, shell));
}

/** Why `command` is not read-only; empty when it is. */
export function unsafeReasons(command: string, shell: Shell = "bash"): string[] {
	if (command.includes("\u0000")) return ["a NUL byte in the command"];
	if (command.trim() === "") return ["empty command"];
	const problems: string[] = [];
	checkCommand(command, shell, problems, 0);
	return [...new Set(problems)];
}

/** Whether plan mode lets `command` run: when every command in it is read-only. */
export function isSafeCommand(command: string, shell: Shell = "bash"): boolean {
	return unsafeReasons(command, shell).length === 0;
}

function checkCommand(command: string, shell: Shell, problems: string[], depth: number): void {
	let segment: Part[] = [];
	const flush = () => {
		if (segment.length > 0) segmentProblems(segment, shell, problems, depth);
		segment = [];
	};
	for (const part of scan(command, shell, problems, depth)) {
		if (part.kind === "op" && /^(;|;;|&|&&|\||\|\||\(|\))$/.test(part.text)) flush();
		else segment.push(part);
	}
	flush();
}
