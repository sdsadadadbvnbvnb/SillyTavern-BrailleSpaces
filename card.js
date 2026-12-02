// Character card texts sent with braille spaces: whole fields or the contents
// of selected XML-like tags, chosen per character without changing the card.
//
// SillyTavern builds the Chat Completion prompt from card fields with no hook
// to mark them, squashes them with neighbouring prompts, and NoAss rebuilds the
// prompt afterwards. So the selected texts are found in the finished prompt at
// conversion time. The raw card text is used: what a macro expands to is not
// known here (and {{random}} differs on every evaluation), so a text is matched
// as its literal pieces in order, with a gap allowed where each macro was.

// Stored in place of a tag path when the whole field is selected.
const WHOLE_FIELD = '*';

// key: settings key; input: editor textarea; read: raw text, as SillyTavern picks it.
// Example dialogues are split into separate messages in the prompt, so they are
// matched line by line.
const CARD_FIELDS = [
    { key: 'description', label: 'Description', input: 'description_textarea', read: (character) => character.description },
    { key: 'personality', label: 'Personality', input: 'personality_textarea', read: (character) => character.personality },
    { key: 'scenario', label: 'Scenario', input: 'scenario_pole', read: (character, chat) => chat?.scenario || character.scenario },
    { key: 'mes_example', label: 'Example dialogues', input: 'mes_example_textarea', read: (character, chat) => chat?.mes_example || character.mes_example, byLine: true },
    { key: 'depth_prompt', label: "Character's Note", input: 'depth_prompt_prompt', read: (character) => character.data?.extensions?.depth_prompt?.prompt },
];

// An opening or closing tag: <name>, <name attr="x">, </name>. Self-closing tags are skipped.
const TAG = /<(\/?)([\p{L}\p{N}_][\p{L}\p{N}_.:-]*)(\s[^<>]*)?>/gu;
const ATTRIBUTE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g;

// Stands for a macro inside a text; never present in real text.
const GAP = '\uFDD3';
const MACRO = /\{\{[^{}]*\}\}/g;
const LEGACY_MACRO = /<(?:USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/gi;
// Shortest literal piece trusted to locate a text in the prompt.
const MIN_ANCHOR = 12;
// Shortest piece trusted to be the text without any other piece found next to
// it, and to follow the previous piece however far on.
const SURE_ANCHOR = 32;
// Shorter pieces are too common to search for; they are left to the gaps.
const MIN_PIECE = 4;
// Longest macro value expected between two pieces.
const GAP_REACH = 120;
// Longest macro value bridged before a long piece ({{getvar}} with a long text,
// {{lastlines}}, blocks of other extensions).
const LONG_REACH = 10000;
// A match stops extending after this much unmatched text.
const MAX_REACH = 2000;
// Long pieces missing in a row after which the rest of a text is given up.
const MAX_MISSES = 3;

/**
 * @typedef {object} TagNode
 * @property {string} name Tag name as written
 * @property {string} lower Tag name in lower case
 * @property {string} attrs Attributes as written
 * @property {string} open Opening tag as written
 * @property {string} key Tells same-named sibling tags apart; '' without attributes
 * @property {string} label Name or attributes the key comes from, for display
 * @property {{name: string, key: string}[]} chain Lower-cased names and keys from the root
 * @property {number} start Offset of the first character after the opening tag
 * @property {number} end Offset of the closing tag
 * @property {TagNode[]} children Nested tags
 */

/**
 * Keys same-named sibling tags by their name attribute (name, else any *name),
 * so editing other attributes keeps a selection; by all attributes when there
 * is no name or the same name comes with other attributes.
 * @param {TagNode[]} siblings Tags under one parent
 */
function setKeys(siblings) {
    const facts = siblings.map((node) => {
        const pairs = [...node.attrs.matchAll(ATTRIBUTE)].map(([, key, ...values]) => [key.toLowerCase(), values.find(value => value !== undefined)]);
        return {
            all: pairs.length ? pairs.map(([key, value]) => `${key}=${value}`).join(' ') : node.attrs.replace(/\s+/g, ' '),
            named: (pairs.find(([key]) => key === 'name') ?? pairs.find(([key]) => key.endsWith('name')))?.[1],
        };
    });
    siblings.forEach((node, i) => {
        const { all, named } = facts[i];
        const clash = named !== undefined && siblings.some((other, j) => other.lower === node.lower && facts[j].named === named && facts[j].all !== all);
        const byName = named !== undefined && !clash;
        node.key = byName ? named : all;
        node.label = byName ? named : node.attrs.replace(/\s+/g, ' ');
    });
}

/**
 * Builds the tree of properly paired tags. Tags without a closing pair are
 * ignored and their paired children move up to the nearest paired ancestor.
 * @param {string} text Field text
 * @returns {TagNode[]} Top-level tags in text order
 */
function parseTags(text) {
    const root = { children: [] };
    const stack = [root];
    for (const match of text.matchAll(TAG)) {
        const [whole, slash, name, attrs = ''] = match;
        if (whole.endsWith('/>')) continue;
        const lower = name.toLowerCase();
        if (!slash) {
            stack.push({ name, lower, attrs: attrs.trim(), open: whole, start: match.index + whole.length, children: [] });
            continue;
        }
        let open = stack.length - 1;
        while (open > 0 && stack[open].lower !== lower) open--;
        if (open === 0) continue;
        const frame = stack[open];
        for (const unclosed of stack.splice(open + 1)) frame.children.push(...unclosed.children);
        stack.pop();
        stack.at(-1).children.push({ ...frame, end: match.index });
    }
    for (const unclosed of stack.splice(1)) root.children.push(...unclosed.children);

    const finish = (nodes, chain) => {
        nodes.sort((a, b) => a.start - b.start);
        setKeys(nodes);
        for (const node of nodes) {
            node.chain = [...chain, { name: node.lower, key: node.key }];
            finish(node.children, node.chain);
        }
    };
    finish(root.children, []);
    return root.children;
}

// A stored tag path: tag names from the field down, joined with "/". A name may
// carry [key] (URI-encoded) to pick one of same-named tags; without it, it stands
// for those tags with any attributes. Paths stored before keys existed have none,
// so they keep selecting what they did.

/**
 * @param {string} path Stored tag path
 * @returns {{name: string, key: string|null}[]} Its segments; key null: any attributes
 */
function parsePath(path) {
    return path.split('/').map((segment) => {
        const [, name, key] = /^([^[]*)(?:\[(.*)\])?$/.exec(segment);
        return { name, key: key === undefined ? null : decodeURIComponent(key) };
    });
}

/**
 * @param {{name: string, key: string|null}[]} pattern Segments of a stored path
 * @param {{name: string, key: string|null}[]} chain Segments of a tag or tree row; key null: a group of variants
 * @returns {boolean} Whether the stored path selects it
 */
function chainMatches(pattern, chain) {
    return pattern.length === chain.length
        && pattern.every((segment, i) => segment.name === chain[i].name && (segment.key === null || segment.key === chain[i].key));
}

/**
 * @param {string} text Field text
 * @param {string[]} paths Selected tag paths
 * @returns {string[]} Contents of the selected tags; a selected tag covers its nested tags
 */
function selectedTagTexts(text, paths) {
    const patterns = paths.map(parsePath);
    const out = [];
    const walk = (nodes) => {
        for (const node of nodes) {
            if (patterns.some(pattern => chainMatches(pattern, node.chain))) out.push(text.slice(node.start, node.end));
            else walk(node.children);
        }
    };
    walk(parseTags(text));
    return out;
}

/**
 * Example dialogues reach the prompt as separate messages with the "Name:"
 * prefix removed, so each line is matched on its own, with and without it.
 * @param {string} text Example dialogue text
 * @returns {string[]} Lines to look for in the prompt
 */
function exampleLines(text) {
    const out = [];
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (!line || /^<START>$/i.test(line)) continue;
        out.push(line);
        const colon = line.indexOf(':');
        if (colon > 0) out.push(line.slice(colon + 1).trim());
    }
    return out;
}

/**
 * Macros can take the whitespace around them: {{trim}} removes the newlines
 * next to it and scoped macros ({{if}}...{{/if}}) trim their content. So pieces
 * are trimmed where they meet a macro; findSegments adds the spaces back.
 * @param {string} text Raw card text
 * @returns {string[]} Its literal pieces, split where macros are
 */
function toPieces(text) {
    let literal = text.replace(LEGACY_MACRO, GAP);
    let previous;
    // Innermost first, so nested macros collapse into one gap.
    do {
        previous = literal;
        literal = literal.replace(MACRO, GAP);
    } while (literal !== previous);
    const pieces = literal.split(GAP);
    return pieces.map((piece, i) => {
        const start = i > 0 ? piece.trimStart() : piece;
        return i < pieces.length - 1 ? start.trimEnd() : start;
    });
}

/**
 * Collects the card texts selected for the current character.
 * @param {object} settings Extension settings
 * @returns {string[][]} Texts to convert, each as its literal pieces; only texts containing a space
 */
export function collectCardSegments(settings) {
    const context = SillyTavern.getContext();
    const power = context.powerUserSettings;
    // Group chats merge the cards of all members; only solo chats are supported.
    const character = context.groupId ? undefined : context.characters[context.characterId];
    const selection = character ? settings.card[character.avatar] : undefined;

    // As SillyTavern prepares a field: trimmed, no carriage returns, newlines optionally collapsed.
    const clean = (text) => {
        const out = String(text ?? '').replace(/\r/g, '').trim();
        return power.collapse_newlines ? out.replace(/\n+/g, '\n') : out;
    };
    const segments = [];
    const add = (text) => {
        if (text.includes(' ')) segments.push(toPieces(text));
    };

    if (settings.persona) add(clean(power.persona_description));
    for (const field of selection ? CARD_FIELDS : []) {
        const paths = selection[field.key];
        if (!paths?.length) continue;
        const text = clean(field.read(character, context.chatMetadata));
        const texts = paths.includes(WHOLE_FIELD) ? [text] : selectedTagTexts(text, paths);
        for (const part of texts) {
            if (field.byLine) exampleLines(part).forEach(add);
            else add(part);
        }
    }
    return segments;
}

/**
 * Picks the piece a text is located by: its first long piece or, for a text of
 * short pieces only, the longest one, and then all pieces must match.
 * @param {string[]} pieces Literal pieces of a text
 * @returns {{anchor: number, strict: boolean} | null} null when there is too little literal text
 *   around macros to tell the text from the rest of the prompt
 */
function pickAnchor(pieces) {
    const anchor = pieces.findIndex(piece => piece.length >= MIN_ANCHOR);
    if (anchor !== -1) return { anchor, strict: false };
    if (pieces.length > 1 && pieces.join('').length < MIN_ANCHOR) return null;
    return { anchor: pieces.reduce((best, piece, i) => (piece.length > pieces[best].length ? i : best), 0), strict: true };
}

/**
 * Extends a match from the anchor over the pieces after it.
 * @param {string} text Prompt message text
 * @param {string[]} pieces Literal pieces of the text looked for
 * @param {number} anchor Index of the anchor piece
 * @param {number} end Offset right after the anchor in the prompt
 * @param {boolean} strict Whether every piece must match
 * @returns {{end: number, tail: number, confirmed: number, broke: number} | null} null when a strict
 *   match fails; tail is the last non-empty piece matched, broke the first long piece missing (-1: none)
 */
function matchForward(text, pieces, anchor, end, strict) {
    let tail = anchor;
    let confirmed = 0;
    let reach = 0;
    let broke = -1;
    // Set while the match goes on unconfirmed: past a long piece that is
    // missing (a dropped {{if}} branch, text changed by {{lowercase}}) or one
    // found only far on (after a long macro value). The next long piece found
    // near confirms the match; otherwise it is cut back to here.
    let pending = null;
    for (let i = anchor + 1; i < pieces.length; i++) {
        const piece = pieces[i];
        const long = piece.length >= MIN_ANCHOR;
        reach += GAP_REACH;
        const window = long ? Math.max(reach, LONG_REACH) : reach;
        const found = strict || piece.length >= MIN_PIECE ? text.slice(end, end + window + piece.length).indexOf(piece) : -1;
        if (found !== -1) {
            if (found > reach && piece.length < SURE_ANCHOR) pending ??= { i, end, tail, confirmed };
            else if (long) pending = null;
            end += found + piece.length;
            if (piece) {
                confirmed++;
                tail = i;
            }
            reach = 0;
        } else if (strict) {
            return null;
        } else if (long && !pending) {
            pending = { i, end, tail, confirmed };
            reach += piece.length;
        } else if (long || reach > MAX_REACH) {
            broke = i;
            break;
        } else {
            reach += piece.length;
        }
    }
    if (pending) ({ i: broke, end, tail, confirmed } = pending);

    // Short pieces after the last one found have nothing later to confirm them:
    // each is taken at its nearest appearance after the match.
    for (let i = tail + 1; i < (broke === -1 ? pieces.length : broke); i++) {
        const found = text.slice(end, end + GAP_REACH + pieces[i].length).indexOf(pieces[i]);
        if (found === -1) break;
        end += found + pieces[i].length;
        if (pieces[i]) {
            confirmed++;
            tail = i;
        }
    }
    return { end, tail, confirmed, broke };
}

/**
 * Extends a match from the anchor back over the pieces before it, all short:
 * each is taken at its nearest appearance before the match.
 * @param {string} text Prompt message text
 * @param {string[]} pieces Literal pieces of the text looked for
 * @param {number} anchor Index of the anchor piece
 * @param {number} start Offset of the anchor in the prompt
 * @param {boolean} strict Whether every piece must match
 * @returns {{start: number, head: number, confirmed: number} | null} null when a strict match fails;
 *   head is the first non-empty piece matched
 */
function matchBackward(text, pieces, anchor, start, strict) {
    let head = anchor;
    let confirmed = 0;
    for (let i = anchor - 1; i >= 0; i--) {
        const windowStart = Math.max(0, start - GAP_REACH - pieces[i].length);
        const found = text.slice(windowStart, start).lastIndexOf(pieces[i]);
        if (found === -1) {
            if (strict) return null;
            break;
        }
        start = windowStart + found;
        if (pieces[i]) {
            confirmed++;
            head = i;
        }
    }
    return { start, head, confirmed };
}

/**
 * Finds every occurrence of the card texts in one prompt message. A text is
 * located by its anchor piece and extended piece by piece over the macro gaps;
 * where a long piece is missing, the rest of the text is looked up anew.
 * @param {string} text Prompt message text
 * @param {string[][]} segments Texts from collectCardSegments
 * @returns {[number, number][]} Start and end offsets
 */
export function findSegments(text, segments) {
    const ranges = [];
    for (const source of segments) {
        // Each rest of the text, by its first piece in source, is looked up once.
        const queued = new Set();
        const queue = [{ from: 0, misses: 0 }];
        while (queue.length) {
            const { from, misses } = queue.pop();
            // A rest keeps a leading gap for what was skipped before it.
            const pieces = from ? ['', ...source.slice(from)] : source;
            const lookUpRest = (index, restMisses) => {
                const next = from ? from + index - 1 : index;
                if (queued.has(next)) return;
                queued.add(next);
                queue.push({ from: next, misses: restMisses });
            };
            const picked = pickAnchor(pieces);
            if (!picked) continue;
            const { anchor, strict } = picked;
            const lone = pieces.filter(Boolean).length === 1;

            let at = text.indexOf(pieces[anchor]);
            // Changed by a macro ({{lowercase}}) or an extension, or not in this message at all.
            if (at === -1 && !strict && anchor + 1 < pieces.length && misses + 1 < MAX_MISSES) {
                lookUpRest(anchor + 1, misses + 1);
            }
            for (; at !== -1; at = text.indexOf(pieces[anchor], at + pieces[anchor].length)) {
                const forward = matchForward(text, pieces, anchor, at + pieces[anchor].length, strict);
                const backward = forward && matchBackward(text, pieces, anchor, at, strict);
                if (!backward) continue;
                let { start } = backward;
                let { end } = forward;
                // Spaces between a trimmed piece and the macro next to it.
                if (backward.head > 0) while (start > 0 && text[start - 1] === ' ') start--;
                if (forward.tail < pieces.length - 1) while (text[end] === ' ') end++;
                // An anchor alone may be a common phrase rather than this text.
                if (forward.confirmed || backward.confirmed || lone || pieces[anchor].length >= SURE_ANCHOR) ranges.push([start, end]);
                // The missing piece may still be further on, after a macro value longer than the reach.
                if (forward.broke !== -1) lookUpRest(forward.broke, 0);
            }
        }
    }
    return ranges;
}

/**
 * @typedef {object} TagRow
 * @property {string} path Path stored when the row is checked
 * @property {{name: string, key: string|null}[]} chain Its segments; key null for a group row
 * @property {string} name Tag name as written
 * @property {string} label Name or attributes of the tag
 * @property {string} open Opening tag as written
 * @property {boolean} group Holds the variants of a tag: same-named tags that differ in attributes
 * @property {boolean} variant One of the variants of a group
 * @property {string[]} texts Contents of every tag the row stands for
 * @property {TagRow[]} children Rows shown under it; for a group, its variants
 */

/**
 * Rows of the tag tree. Same-named tags with the same key are one row and pool
 * their nested tags; same-named tags with different keys go under a group row.
 * @param {string} text Field text
 * @param {TagNode[]} nodes Sibling tags
 * @param {{path: string, chain: object[]}} [above] Place of the row they are in
 * @returns {TagRow[]}
 */
function tagRows(text, nodes, above = { path: '', chain: [] }) {
    const byName = new Map();
    for (const node of nodes) {
        const variants = byName.get(node.lower) ?? new Map();
        byName.set(node.lower, variants);
        let entry = variants.get(node.key);
        if (!entry) variants.set(node.key, entry = { node, texts: [], children: [] });
        entry.texts.push(text.slice(node.start, node.end));
        entry.children.push(...node.children);
    }
    const placeOf = (lower, pathKey, chainKey) => ({
        path: (above.path ? above.path + '/' : '') + (pathKey === null ? lower : `${lower}[${encodeURIComponent(pathKey)}]`),
        chain: [...above.chain, { name: lower, key: chainKey }],
    });
    const rowOf = ({ node, texts, children }, variant) => {
        // A lone tag without attributes keeps a plain path, as paths were before keys.
        const place = placeOf(node.lower, node.key === '' && !variant ? null : node.key, node.key);
        return { ...place, name: node.name, label: node.label, open: node.open, group: false, variant, texts, children: tagRows(text, children, place) };
    };
    return [...byName.values()].map((variants) => {
        const entries = [...variants.values()];
        if (entries.length === 1) return rowOf(entries[0], false);
        const { node } = entries[0];
        return {
            ...placeOf(node.lower, null, null),
            name: node.name,
            label: '',
            open: '',
            group: true,
            variant: false,
            texts: entries.flatMap(entry => entry.texts),
            children: entries.map(entry => rowOf(entry, true)),
        };
    });
}

/**
 * @param {object} settings Extension settings
 * @param {string} oldAvatar Previous avatar file name
 * @param {string} newAvatar New avatar file name
 */
export function renameCardSelection(settings, oldAvatar, newAvatar) {
    if (!settings.card[oldAvatar] || oldAvatar === newAvatar) return;
    settings.card[newAvatar] = settings.card[oldAvatar];
    delete settings.card[oldAvatar];
}

const SIZE_FORMAT = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

/**
 * Adds the collapsed "Braille Spaces" block to the character editor: a tree of
 * the card fields of the open character and of the tags inside them.
 * @param {object} settings Extension settings
 * @param {() => void} save Saves the settings
 * @returns {() => void} Refreshes the block for the character being edited
 */
export function renderCardPanel(settings, save) {
    const block = $(`
    <div id="braille_spaces_card" class="braille-spaces-card inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <span>Braille Spaces<span id="braille_spaces_card_count" class="braille-spaces-count"></span></span>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <small class="braille-spaces-hint">Checked fields and tags go to the model with braille spaces. A checked tag includes the tags inside it. Same-named tags with different attributes are grouped: open the group to pick one. Saved per character; the card itself is not changed.</small>
            <div id="braille_spaces_card_list" class="braille-spaces-tree"></div>
        </div>
    </div>`);
    $('#descriptionWrapper').after(block);

    const list = block.find('#braille_spaces_card_list').get(0);
    const count = block.find('#braille_spaces_card_count');
    let avatar;
    // Groups opened or closed by hand, by field and path; reset for another character.
    const opened = new Map();
    let openedFor;

    /**
     * @param {HTMLElement} parent Element the node goes into
     * @param {{field: string, path: string, name: string, tag?: boolean, label?: string, hint?: string, repeat?: number,
     *   text: string, checked: boolean, covered: boolean, group?: boolean}} row
     *   label: name or attributes shown after the tag; text: what the row covers, for its token count;
     *   covered: inside a checked field or tag, so already converted with it
     * @returns {HTMLElement} The node
     */
    const addNode = (parent, { field, path, name, tag = false, label = '', hint = '', repeat = 1, text, checked, covered, group = false }) => {
        const node = document.createElement('div');
        node.className = 'braille-spaces-node';
        const row = document.createElement('label');
        row.className = 'braille-spaces-row';
        row.classList.toggle('braille-spaces-on', checked && !covered);
        row.classList.toggle('braille-spaces-covered', covered);

        const input = document.createElement('input');
        input.type = 'checkbox';
        input.dataset.field = field;
        input.dataset.path = path;
        // A covered row shows as included; its own choice is kept for when the parent is unchecked.
        input.dataset.own = checked ? '1' : '';
        input.checked = checked || covered;
        input.disabled = covered;

        const title = document.createElement('span');
        title.className = 'braille-spaces-name';
        title.title = hint;
        if (tag) {
            const bracket = (text) => Object.assign(document.createElement('span'), { className: 'braille-spaces-bracket', textContent: text });
            const tagName = Object.assign(document.createElement('span'), { className: 'braille-spaces-tag' });
            tagName.append(bracket('<'), name, bracket('>'));
            title.append(tagName);
            if (label) title.append(Object.assign(document.createElement('span'), { className: 'braille-spaces-label', textContent: label }));
        } else {
            title.textContent = name;
        }
        row.append(input, title);
        if (group) {
            const toggle = Object.assign(document.createElement('span'), { className: 'braille-spaces-badge braille-spaces-toggle', tabIndex: 0, title: 'Show or hide the variants' });
            toggle.setAttribute('role', 'button');
            toggle.append(`\u00D7${repeat}`, Object.assign(document.createElement('i'), { className: 'fa-solid fa-chevron-down' }));
            row.append(toggle);
        } else if (repeat > 1) {
            row.append(Object.assign(document.createElement('span'), { className: 'braille-spaces-badge', textContent: `\u00D7${repeat}`, title: `${repeat} tags with this path` }));
        }
        // The text is counted as written, like the matching uses it: substituting
        // macros here would run them again ({{setvar}}, {{random}}).
        const size = Object.assign(document.createElement('span'), { className: 'braille-spaces-size', textContent: '\u2026' });
        row.append(size);
        SillyTavern.getContext().getTokenCountAsync(text).then((tokens) => {
            size.textContent = SIZE_FORMAT.format(tokens);
            size.title = `${tokens} tokens`;
        }, () => {
            size.textContent = '?';
            size.title = 'Could not count tokens';
        });

        node.append(row);
        parent.append(node);
        return node;
    };

    const branchOf = (node) => {
        let branch = node.querySelector(':scope > .braille-spaces-branch');
        if (!branch) {
            branch = document.createElement('div');
            branch.className = 'braille-spaces-branch';
            node.append(branch);
        }
        return branch;
    };

    const refresh = () => {
        const context = SillyTavern.getContext();
        avatar = context.groupId ? undefined : context.characters[context.characterId]?.avatar;
        block.toggle(!!avatar);
        list.replaceChildren();
        if (!avatar) return;
        if (avatar !== openedFor) {
            opened.clear();
            openedFor = avatar;
        }

        const selection = settings.card[avatar] ?? {};
        let total = 0;
        for (const field of CARD_FIELDS) {
            const text = String($(`#${field.input}`).val() ?? '');
            if (!text.trim()) continue;
            const paths = selection[field.key] ?? [];
            const whole = paths.includes(WHOLE_FIELD);
            total += whole ? 1 : 0;
            const root = addNode(list, { field: field.key, path: WHOLE_FIELD, name: field.label, text, checked: whole, covered: false });
            root.classList.add('braille-spaces-field');

            const rows = tagRows(text, parseTags(text));
            // Stored paths that are no row here (stored before keys existed, or for tags
            // whose attributes changed) still select what they match when sending; the
            // topmost rows they match show them.
            const rowPaths = new Set();
            const collect = (level) => level.forEach((row) => {
                rowPaths.add(row.path);
                collect(row.children);
            });
            collect(rows);
            const loose = paths.filter(path => path !== WHOLE_FIELD && !rowPaths.has(path)).map(parsePath);
            const isOwn = (row, parent) => paths.includes(row.path)
                || loose.some(pattern => chainMatches(pattern, row.chain) && !(parent && chainMatches(pattern, parent.chain)));

            /** @returns {boolean} Whether the row or a row inside it is checked */
            const render = (into, row, parent, covered) => {
                const own = isOwn(row, parent);
                total += own && !covered ? 1 : 0;
                const node = addNode(into, {
                    field: field.key,
                    path: row.path,
                    name: row.variant ? row.label || '(no attributes)' : row.name,
                    tag: !row.variant,
                    label: row.variant ? '' : row.label,
                    hint: row.group ? `${row.texts.length} <${row.name}> tags with different attributes` : row.open,
                    repeat: row.texts.length,
                    text: row.texts.join('\n'),
                    checked: own,
                    covered,
                    group: row.group,
                });
                let inside = false;
                for (const child of row.children) inside = render(branchOf(node), child, row, covered || own) || inside;
                if (row.group) {
                    node.dataset.group = `${field.key}/${row.path}`;
                    node.classList.toggle('braille-spaces-collapsed', !(opened.get(node.dataset.group) ?? inside));
                    node.querySelector(':scope > .braille-spaces-row input').indeterminate = !own && !covered && inside;
                }
                return own || inside;
            };
            for (const row of rows) render(branchOf(root), row, null, whole);
        }
        if (!list.childElementCount) {
            list.append(Object.assign(document.createElement('small'), { className: 'braille-spaces-hint', textContent: 'The card has no text yet.' }));
        }
        count.text(total || '');
    };

    const toggleGroup = (toggle) => {
        const node = toggle.closest('.braille-spaces-node');
        opened.set(node.dataset.group, !node.classList.toggle('braille-spaces-collapsed'));
    };
    block.on('click', '.braille-spaces-toggle', function (event) {
        // Keeps the row label from toggling its checkbox.
        event.preventDefault();
        toggleGroup(this);
    });
    block.on('keydown', '.braille-spaces-toggle', function (event) {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        toggleGroup(this);
    });

    block.on('change', 'input[type="checkbox"]', function () {
        if (!avatar) return;
        // Rebuilt from the rows on screen, which also drops tags that left the card.
        const field = this.dataset.field;
        const paths = [...list.querySelectorAll(`input[data-field="${field}"]`)]
            .filter(input => (input.disabled ? input.dataset.own : input.checked))
            .map(input => input.dataset.path);
        const selection = settings.card[avatar] ??= {};
        if (paths.length) selection[field] = paths;
        else delete selection[field];
        if (!Object.keys(selection).length) delete settings.card[avatar];
        save();
        refresh();
    });

    // Tags follow edits of the card text.
    let timer;
    $(CARD_FIELDS.map(field => `#${field.input}`).join(',')).on('input', () => {
        clearTimeout(timer);
        timer = setTimeout(refresh, 500);
    });

    refresh();
    return refresh;
}
