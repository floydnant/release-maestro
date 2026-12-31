// Exception text is the only free text in a local record. Scrub before truncating
// so a long credential, path or SQL statement cannot lose its identifying suffix.
const credential =
    /\b(?:[\w-]*(?:authorization|password|passwd|passphrase|cookies?|secret|token|(?:api|access|private)[_ -]?key|signature|session[_ -]?id)|bearer|basic)(?:\s*[:=]|\s+\S|$)/i
const privateField =
    /\b(?:mailbox(?! name is not set)(?:[_ -]?name)?|subject|sender|recipient|(?:plain[_ -]?|html[_ -]?)?body|settings?(?=\s*[:=.]|\s+\w+=)|params?|message[_ -]?id|emailPluginConfig|folders|artist|title|user(?:name)?|snoozeHours|hideUnplayableReleases|onboardingSkipped)(?:[.:=]|\s+\S|$)/i
const query =
    /\b(?:failed (?:to run the )?query|sql\s*[:=]|select .+ from |insert (?:or \w+ )?into |update \S+ set |delete from |(?:create|alter|drop) (?:(?:unique|temp|temporary) )?(?:table|index|trigger) )/i
const location = /[/\\@]|\b(?:mailto|data|blob):|\b[\w-]+\.(?:com|org|net|io|dev|test|invalid)\b/i
const file = /\.(?:[a-z][a-z0-9]{0,9}|\d[a-z][a-z0-9]{0,8}|669)\b/i
// Dotted runtime symbols and SQLite identifiers can resemble filenames.
const runtimeFailure =
    /^(?:object null|boolean (?:true|false)|number (?:NaN|-?Infinity|-?\d+(?:\.\d+)?(?:e[+-]\d+)?)|(?:[a-z_$][\w$]*\.)*[a-z_$][\w$]*) is not (?:a function|iterable(?: \(cannot read property Symbol\(Symbol\.(?:asyncIterator|iterator)\)\))?)$/i
const sqliteIdentifier =
    /^(?:(?:(?:UNIQUE|NOT NULL) constraint failed|no such (?:column|table|index)|ambiguous column name|duplicate column name): [\w.]+(?:, [\w.]+)*|table \w+ has no column named \w+)$/i
const payload =
    /^(?:\[\s*(?:$|["{[])|Command failed:|Unexpected token .+JSON|NG0100:)|\b(?:is not valid JSON|Mail got an error:)|[{}]|<\w+[\s>]/i
const redacted = { messageRedacted: true }

interface ExceptionText {
    errorMessage?: string
    messageRedacted?: boolean
}

/** Only the first line is prose. Subsequent lines can be SQL, parameters or payloads. */
export function exceptionText(message: string, name: string): ExceptionText {
    if (!message) return {}
    if (['AppleMailExportError', 'MetadataEngineException', 'ZodError'].includes(name)) return redacted
    const text = message
        .slice(0, 4096)
        .split(/[\r\n]/, 1)[0]
        ?.trim()
    if (!text || (message.length > 4096 && !/[\r\n]/.test(message.slice(0, 4096)))) return redacted
    if (query.test(text)) return { ...redacted, errorMessage: 'Database query failed' }
    if (payload.test(text) || /^Error invoking remote method /.test(text)) return redacted
    if (
        text.length <= 512 &&
        (runtimeFailure.test(text) || (name === 'SqliteError' && sqliteIdentifier.test(text)))
    )
        return { errorMessage: text, ...(text !== message ? redacted : {}) }

    // A filename can contain apostrophes, spaces and punctuation. Find paths
    // and labels before processing quoted strings. Stop at an earlier delimiter
    // instead of trying to guess where a private value ends.
    let safe = text
        .replace(/\b[a-z][\w+.-]*:\/\/\S+/gi, '[redacted]')
        // Node embeds the executable's absolute path in spawn failures. Keep
        // the operation here and the OS code from the original cause.
        .replace(/\bspawn (?:[A-Z]:[\\/]|\/|\\\\).*/i, 'spawn [redacted]')
    // Detect a filename before a word in the title can look like a field label.
    for (const pattern of [file, location, credential, privateField]) {
        const match = pattern.exec(safe)
        if (!match) continue
        const prefix = safe.slice(0, match.index + 1)
        // Commas can be part of a filename. Preserve an OS operation's reason
        // or a leading context label, never a partial filename.
        const reason = /^E[A-Z]+: [a-z ]+, /.exec(prefix)
        if (pattern === file && !reason) return redacted
        safe = reason ? reason[0].slice(0, -2) : prefix.slice(0, Math.max(prefix.indexOf(': '), 0))
    }
    safe = safe
        .replace(/^(Cannot read properties of (?:undefined|null)) \(reading .*/, '$1')
        .replace(/\b(?:[\w-]{32,}|[\w-]{8,}\.[\w-]+\.[\w-]+)\b/g, '[redacted]')
    if (name === 'SqliteError') safe = safe.replace(/\x60(\w{1,64})\x60/g, '$1')
    // A contraction isn't an opening quote. Don't guess where a value
    // containing escaped or unmatched quotes ends.
    safe = safe.replace(/(?<!\w)['"\x60].*/, '[redacted]')
    const errorMessage = safe.trim().slice(0, 512)
    if (!errorMessage || errorMessage === '[redacted]') return redacted
    return errorMessage === message ? { errorMessage } : { errorMessage, ...redacted }
}
