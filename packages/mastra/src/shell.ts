/**
 * Shell helpers. Scripts are POSIX sh (busybox ash, dash and bash run them).
 *
 * Data travels in K8_* environment variables rather than argv: the kosa8
 * Cloud API takes at most 8192 characters per argument but a 64 KiB body.
 */

/** Shell-quotes one argument for `/bin/sh`. */
export function shellQuote(arg: string): string {
  if (arg === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** `command` followed by its shell-quoted `args`. */
export function joinCommand(command: string, args: readonly string[] = []): string {
  return args.length ? `${command} ${args.map(shellQuote).join(' ')}` : command;
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Throws on an environment variable name a shell cannot set. */
export function checkEnvNames(env: Record<string, string>): void {
  for (const k of Object.keys(env)) {
    if (!ENV_KEY.test(k)) throw new Error(`invalid environment variable name ${JSON.stringify(k)}`);
  }
}

/** Later sources win; an `undefined` value removes the key. */
export function mergeEnv(
  ...sources: Array<Record<string, string | undefined> | NodeJS.ProcessEnv | undefined>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const src of sources) {
    if (!src) continue;
    for (const [k, v] of Object.entries(src)) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
  }
  return out;
}

/**
 * Runs K8_CMD (or the script file K8_CMDFILE) in K8_CWD with stdin from
 * /dev/null. With K8_ERR set, stderr goes to that file (a background
 * command's output file holds stdout only then).
 */
export const RUN_SCRIPT = [
  'c=$K8_CMD; cf=$K8_CMDFILE; w=$K8_CWD; e=$K8_ERR; unset K8_CMD K8_CMDFILE K8_CWD K8_ERR',
  'if [ -n "$e" ]; then mkdir -p "${e%/*}" 2>/dev/null; exec 2>"$e"; fi',
  'if [ -n "$w" ]; then cd "$w" || exit $?; fi',
  'if [ -n "$cf" ]; then sh "$cf" </dev/null; r=$?; rm -f "$cf"; exit $r; fi',
  'exec sh -c "$c" </dev/null',
].join('\n');

/**
 * $1 path, $2 w (truncate, making parent folders) or a (append), $3 octal
 * mode or empty; data (base64) in K8_DATA. Errors go to stderr as K8ERR:<code>.
 */
export const EXEC_UPLOAD_SCRIPT = [
  'p=$1; m=$2; md=$3; d=$K8_DATA; unset K8_DATA',
  'if [ "$m" = w ]; then',
  '  dir=${p%/*}; [ -z "$dir" ] && dir=/',
  '  mkdir -p "$dir" 2>/dev/null || { echo K8ERR:permission_denied >&2; exit 22; }',
  '  ( : > "$p" ) 2>/dev/null || { echo K8ERR:permission_denied >&2; exit 23; }',
  'fi',
  'if [ -n "$d" ]; then',
  '  command -v base64 >/dev/null 2>&1 || { echo K8ERR:base64_missing >&2; exit 24; }',
  '  printf %s "$d" | base64 -d >> "$p" || { echo K8ERR:write_failed >&2; exit 25; }',
  'fi',
  'if [ -n "$md" ]; then chmod "$md" "$p" || exit 26; fi',
].join('\n');

/** $1 file, $2 byte offset, $3 most bytes: that part of the file, base64. Nothing if the file is missing. */
export const READ_PART_SCRIPT = [
  'f=$1; o=$2; n=$3',
  '[ -f "$f" ] || exit 0',
  'tail -c +$((o + 1)) "$f" 2>/dev/null | head -c "$n" | base64',
].join('\n');

/** $@ files to remove (best effort). */
export const REMOVE_SCRIPT = 'rm -f "$@" 2>/dev/null; exit 0';
