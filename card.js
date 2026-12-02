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
export const WHOLE_FIELD = '*';

// key: settings key; input: editor textarea; read: raw text, as SillyTavern picks it.
// Example dialogues are split into separate messages in the prompt, so they are
// matched line by line.
export const CARD_FIELDS = [
    { key: 'description', label: 'Description', input: 'description_textarea', read: (character) => character.description },
    { key: 'personality', label: 'Personality', input: 'personality_textarea', read: (character) => character.personality },
    { key: 'scenario', label: 'Scenario', input: 'scenario_pole', read: (character, chat) => chat?.scenario || character.scenario },
    { key: 'mes_example', label: 'Example dialogues', input: 'mes_example_textarea', read: (character, chat) => chat?.mes_example || character.mes_example, byLine: true },
    { key: 'depth_prompt', label: "Character's Note", input: 'depth_prompt_prompt', read: (character) => character.data?.extensions?.depth_prompt?.prompt },
];

// An opening or closing tag: <name>, <name attr="x">, </name>. Self-closing tags are skipped.
const TAG = /<(\/?)([\p{L}\p{N}_][\p{L}\p{N}_.:-]*)(?:\s[^<>]*)?>/gu;
const MAX_INDENT = 6;

// Stands for a macro inside a text; never present in real text.
const GAP = '\uFDD3';
const MACRO = /\{\{[^{}]*\}\}/g;
const LEGACY_MACRO = /<(?:USER|BOT|CHAR|GROUP|CHARIFNOTGROUP)>/gi;
const TRIM_MACRO = /\n*\{\{trim\}\}\n*/gi;
// Shortest literal piece trusted to locate a text in the prompt.
const MIN_ANCHOR = 12;
// Shortest piece trusted to be the text without any other piece found next to it.
const SURE_ANCHOR = 32;
// Shorter pieces are too common to search for; they are left to the gaps.
const MIN_PIECE = 4;
// Longest macro value expected between two pieces.
const GAP_REACH = 120;
// A match stops extending after this much unmatched text.
const MAX_REACH = 2000;

/**
 * @typedef {object} TagNode
 * @property {string} name Tag name as written
 * @property {string} path Lower-cased names from the root, joined with "/"
 * @property {number} start Offset of the first character after the opening tag
 * @property {number} end Offset of the closing tag
 * @property {TagNode[]} children Nested tags
 */

/**
 * Builds the tree of properly paired tags. Tags without a closing pair are
 * ignored and their paired children move up to the nearest paired ancestor.
 * @param {string} text Field text
 * @returns {TagNode[]} Top-level tags in text order
 */
export function parseTags(text) {
    const root = { name: '', path: '', start: 0, children: [] };
    const stack = [root];
    for (const match of text.matchAll(TAG)) {
        const [whole, slash, name] = match;
        if (whole.endsWith('/>')) continue;
        const lower = name.toLowerCase();
        if (!slash) {
            stack.push({ name, lower, start: match.index + whole.length, children: [] });
            continue;
        }
        let open = stack.length - 1;
        while (open > 0 && stack[open].lower !== lower) open--;
        if (open === 0) continue;
        const frame = stack[open];
        for (const unclosed of stack.splice(open + 1)) frame.children.push(...unclosed.children);
        stack.pop();
        stack.at(-1).children.push({ name: frame.name, path: '', start: frame.start, end: match.index, children: frame.children });
    }
    for (const unclosed of stack.splice(1)) root.children.push(...unclosed.children);

    const setPaths = (nodes, prefix) => {
        nodes.sort((a, b) => a.start - b.start);
        for (const node of nodes) {
            node.path = prefix + node.name.toLowerCase();
            setPaths(node.children, node.path + '/');
        }
    };
    setPaths(root.children, '');
    return root.children;
}

/**
 * @param {string} text Field text
 * @param {string[]} paths Selected tag paths
 * @returns {string[]} Contents of the selected tags; a selected tag covers its nested tags
 */
function selectedTagTexts(text, paths) {
    const selected = new Set(paths);
    const out = [];
    const walk = (nodes) => {
        for (const node of nodes) {
            if (selected.has(node.path)) out.push(text.slice(node.start, node.end));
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
 * @param {string} text Raw card text
 * @returns {string[]} Its literal pieces, split where macros are
 */
function toPieces(text) {
    // {{trim}} also removes the newlines around it.
    let literal = text.replace(TRIM_MACRO, GAP).replace(LEGACY_MACRO, GAP);
    let previous;
    // Innermost first, so nested macros collapse into one gap.
    do {
        previous = literal;
        literal = literal.replace(MACRO, GAP);
    } while (literal !== previous);
    return literal.split(GAP);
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
        const pieces = toPieces(text);
        if (pieces.some(piece => piece.includes(' '))) segments.push(pieces);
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
 * Finds every occurrence of the card texts in one prompt message. A text is
 * located by its first long piece and extended piece by piece over the macro
 * gaps; where a long piece is missing, the rest of the text is looked up anew.
 * A text made of short pieces only must match all of them.
 * @param {string} text Prompt message text
 * @param {string[][]} segments Texts from collectCardSegments
 * @returns {[number, number][]} Start and end offsets
 */
export function findSegments(text, segments) {
    const ranges = [];
    // Empty pieces stay: they mark a text that starts or ends with a macro.
    const queue = [...segments];
    while (queue.length) {
        const pieces = queue.pop();
        let anchor = pieces.findIndex(piece => piece.length >= MIN_ANCHOR);
        const strict = anchor === -1;
        // Too little literal text around macros to tell it from the rest of the prompt.
        if (strict && pieces.length > 1 && pieces.join('').length < MIN_ANCHOR) continue;
        if (strict) anchor = pieces.reduce((best, piece, i) => (piece.length > pieces[best].length ? i : best), 0);
        const searched = (piece) => strict || piece.length >= MIN_PIECE;
        const lone = pieces.filter(Boolean).length === 1;
        const breaks = new Set();

        for (let at = text.indexOf(pieces[anchor]); at !== -1; at = text.indexOf(pieces[anchor], at + pieces[anchor].length)) {
            let end = at + pieces[anchor].length;
            let confirmed = 0;
            let last = anchor;
            let reach = 0;
            let broke = -1;
            let missed = false;
            for (let i = anchor + 1; i < pieces.length; i++) {
                const piece = pieces[i];
                reach += GAP_REACH;
                const found = searched(piece) ? text.slice(end, end + reach + piece.length).indexOf(piece) : -1;
                if (found !== -1) {
                    end += found + piece.length;
                    if (piece) confirmed++;
                    last = i;
                    reach = 0;
                } else if (strict) {
                    missed = true;
                    break;
                } else if (piece.length >= MIN_ANCHOR || reach > MAX_REACH) {
                    broke = i;
                    break;
                } else {
                    reach += piece.length;
                }
            }
            if (missed) continue;

            // Short pieces after the last one found have nothing later to confirm
            // them, nor have the pieces before the anchor (all short): each is
            // taken at its nearest appearance next to the match.
            for (let i = last + 1; i < (broke === -1 ? pieces.length : broke); i++) {
                const found = text.slice(end, end + GAP_REACH + pieces[i].length).indexOf(pieces[i]);
                if (found === -1) break;
                end += found + pieces[i].length;
                if (pieces[i]) confirmed++;
            }
            let start = at;
            for (let i = anchor - 1; i >= 0; i--) {
                const from = Math.max(0, start - GAP_REACH - pieces[i].length);
                const found = text.slice(from, start).lastIndexOf(pieces[i]);
                if (found !== -1) {
                    start = from + found;
                    if (pieces[i]) confirmed++;
                } else {
                    missed = strict;
                    break;
                }
            }

            if (missed) continue;
            // An anchor alone may be a common phrase rather than this text.
            if (confirmed || lone || pieces[anchor].length >= SURE_ANCHOR) ranges.push([start, end]);
            if (broke !== -1 && broke + 1 < pieces.length && !breaks.has(broke)) {
                breaks.add(broke);
                // The leading gap stands for the missing piece.
                queue.push(['', ...pieces.slice(broke + 1)]);
            }
        }
    }
    return ranges;
}

/**
 * @param {string} text Field text
 * @returns {{path: string, name: string, depth: number, count: number, chars: number}[]} Distinct tag paths
 *   in text order; repeated tags with the same path are one row
 */
export function listTagPaths(text) {
    const rows = new Map();
    const walk = (nodes, depth) => {
        for (const node of nodes) {
            let row = rows.get(node.path);
            if (!row) {
                row = { path: node.path, name: node.name, depth, count: 0, chars: 0 };
                rows.set(node.path, row);
            }
            row.count++;
            row.chars += node.end - node.start;
            walk(node.children, depth + 1);
        }
    };
    walk(parseTags(text), 0);
    return [...rows.values()];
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

/**
 * Adds the collapsed "Braille Spaces" block to the character editor. The block
 * shows one row per field and per tag of the open character.
 * @param {object} settings Extension settings
 * @param {() => void} save Saves the settings
 * @returns {() => void} Refreshes the block for the character being edited
 */
export function renderCardPanel(settings, save) {
    const block = $(`
    <div id="braille_spaces_card" class="braille-spaces-card inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <span>Braille Spaces <small id="braille_spaces_card_count"></small></span>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <small>Checked fields and tags are sent with braille spaces. A checked tag covers the tags inside it. Saved per character; the card is not changed.</small>
            <div id="braille_spaces_card_list" class="braille-spaces-card-list"></div>
        </div>
    </div>`);
    $('#descriptionWrapper').after(block);

    const list = block.find('#braille_spaces_card_list').get(0);
    const count = block.find('#braille_spaces_card_count');
    let avatar;

    const addRow = (field, path, name, note, depth, checked, covered) => {
        const label = document.createElement('label');
        label.className = 'checkbox_label braille-spaces-card-row' + (covered ? ' braille-spaces-covered' : '');
        label.style.paddingLeft = `${Math.min(depth, MAX_INDENT) * 1.2}em`;
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.dataset.field = field;
        input.dataset.path = path;
        input.checked = checked;
        input.disabled = covered;
        const title = document.createElement('span');
        title.textContent = name;
        const size = document.createElement('small');
        size.textContent = note;
        label.append(input, title, size);
        list.append(label);
    };

    const refresh = () => {
        const context = SillyTavern.getContext();
        avatar = context.groupId ? undefined : context.characters[context.characterId]?.avatar;
        block.toggle(!!avatar);
        list.replaceChildren();
        if (!avatar) return;

        const selection = settings.card[avatar] ?? {};
        let total = 0;
        for (const field of CARD_FIELDS) {
            const text = String($(`#${field.input}`).val() ?? '');
            if (!text.trim()) continue;
            const paths = selection[field.key] ?? [];
            const whole = paths.includes(WHOLE_FIELD);
            total += whole ? 1 : 0;
            addRow(field.key, WHOLE_FIELD, field.label, `${text.length} chars`, 0, whole, false);

            // Paths of checked ancestors, by depth: a row under any of them is already covered.
            const checkedAbove = [];
            for (const row of listTagPaths(text)) {
                checkedAbove.length = row.depth;
                const covered = whole || checkedAbove.some(Boolean);
                const checked = paths.includes(row.path);
                checkedAbove[row.depth] = checked;
                total += checked && !covered ? 1 : 0;
                const repeat = row.count > 1 ? ` \u00D7${row.count}` : '';
                addRow(field.key, row.path, `<${row.name}>${repeat}`, `${row.chars} chars`, row.depth + 1, checked, covered);
            }
        }
        count.text(total ? `(${total})` : '');
    };

    block.on('change', 'input[type="checkbox"]', function () {
        if (!avatar) return;
        // Rebuilt from the rows on screen, which also drops tags that left the card.
        const field = this.dataset.field;
        const paths = [...list.querySelectorAll('input:checked')]
            .filter(input => input.dataset.field === field)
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
