// Sends chat messages and World Info entries with braille blank (U+2800) instead
// of spaces, without touching the stored chat, lorebooks, or World Info key scanning.
//
// SillyTavern scans World Info keys on the prompt-regexed chat, so a prompt-only
// regex that swaps spaces breaks multi-word keys. This extension instead wraps
// the target texts in marker characters on per-generation copies:
// - chat messages in the generation interceptor, which runs before World Info scanning;
// - activated World Info entries after the last scan loop, right before the
//   World Info prompt is assembled.
// The spaces inside the markers are swapped only once the final Chat Completion
// prompt is ready.

const MODULE_NAME = 'brailleSpaces';
const BRAILLE_BLANK = '\u2800';

// Unicode noncharacters: never present in real text, kept by trim() and JSON,
// and treated as non-word characters by World Info whole-word matching.
const SPAN_START = '\uFDD0';
const SPAN_END = '\uFDD1';
const SLOT_SEPARATOR = '\uFDD2';
const MARKED_SPAN = /\uFDD0([^\uFDD0\uFDD1]*)\uFDD1/g;
const ANY_MARKER = /[\uFDD0\uFDD1]/g;

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    depth: 2,
    wholeChat: false,
    worldInfo: false,
    characterOnly: false,
});

const { eventSource, eventTypes, extensionSettings, saveSettingsDebounced } = SillyTavern.getContext();

extensionSettings[MODULE_NAME] = { ...DEFAULT_SETTINGS, ...extensionSettings[MODULE_NAME] };
const settings = extensionSettings[MODULE_NAME];

// Set by the interceptor of a real Chat Completion generation and consumed by its
// World Info scan, so World Info lookups made outside a generation never get markers.
let markNextWorldInfoScan = false;

/**
 * @param {string} text Text to wrap
 * @returns {string} Text wrapped in span markers
 */
function wrap(text) {
    return SPAN_START + text + SPAN_END;
}

/**
 * Generation interceptor: marks the chat messages to convert, newest first.
 * N counts only the selected messages: all of them, or only character (non-user)
 * messages, the set the regex AI Output placement covers. On continue the newest
 * message is the prefill being continued, so it is skipped, as the regex engine
 * does with its depth -1.
 * @param {object[]} chat Per-generation copies of the chat messages
 * @param {number} _contextSize Unused
 * @param {function} _abort Unused
 * @param {string} type Generation type
 */
globalThis.brailleSpacesInterceptor = function (chat, _contextSize, _abort, type) {
    // Markers are removed only on CHAT_COMPLETION_PROMPT_READY, which other APIs never emit.
    if (!settings.enabled || SillyTavern.getContext().mainApi !== 'openai') {
        return;
    }

    markNextWorldInfoScan = settings.worldInfo;

    const limit = settings.wholeChat ? Infinity : settings.depth;
    let counted = 0;
    for (let i = chat.length - (type === 'continue' ? 2 : 1); i >= 0 && counted < limit; i--) {
        const message = chat[i];
        if (settings.characterOnly && message?.is_user) {
            continue;
        }
        counted++;
        if (typeof message?.mes === 'string' && message.mes !== '') {
            message.mes = wrap(message.mes);
        }
    }
};

/**
 * Marks activated World Info entries after the final scan loop. The entries are
 * per-scan copies, and keys and recursion have already been evaluated.
 * @param {object} args WORLDINFO_SCAN_DONE payload
 */
function onWorldInfoScanDone(args) {
    if (!markNextWorldInfoScan || args?.state?.next) {
        return;
    }
    markNextWorldInfoScan = false;

    for (const entry of args.activated.entries.values()) {
        if (typeof entry.content === 'string' && entry.content.trim() && !entry.content.startsWith(SPAN_START)) {
            entry.content = wrap(entry.content);
        }
    }
}

/**
 * Collects every text field of the final prompt, in prompt order.
 * @param {object[]} chat Final Chat Completion messages
 * @returns {{owner: object, key: string}[]}
 */
function collectTextSlots(chat) {
    const slots = [];
    for (const message of chat) {
        if (typeof message?.content === 'string') {
            slots.push({ owner: message, key: 'content' });
        } else if (Array.isArray(message?.content)) {
            for (const part of message.content) {
                if (part?.type === 'text' && typeof part.text === 'string') {
                    slots.push({ owner: part, key: 'text' });
                }
            }
        }
    }
    return slots;
}

/**
 * Replaces spaces inside marked spans and strips all markers. Slots are joined
 * so a span split across messages (e.g. by NoAss separators) is still matched;
 * unpaired markers are dropped without converting anything.
 * @param {{chat: object[]}} data CHAT_COMPLETION_PROMPT_READY payload
 */
function onPromptReady({ chat }) {
    const slots = collectTextSlots(chat);
    const texts = slots.map(slot => slot.owner[slot.key]);
    if (!texts.some(text => text.includes(SPAN_START) || text.includes(SPAN_END))) {
        return;
    }

    const converted = texts
        .join(SLOT_SEPARATOR)
        .replace(MARKED_SPAN, (_, inner) => inner.replaceAll(' ', BRAILLE_BLANK))
        .replace(ANY_MARKER, '')
        .split(SLOT_SEPARATOR);

    slots.forEach((slot, i) => {
        slot.owner[slot.key] = converted[i];
    });
}

function renderSettings() {
    const html = `
    <div class="braille-spaces-settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Braille Spaces</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <label class="checkbox_label" for="braille_spaces_enabled">
                    <input id="braille_spaces_enabled" type="checkbox">
                    <span>Enabled</span>
                </label>
                <label class="checkbox_label" for="braille_spaces_character_only">
                    <input id="braille_spaces_character_only" type="checkbox">
                    <span>Character messages only (user messages keep normal spaces)</span>
                </label>
                <label id="braille_spaces_depth_label" for="braille_spaces_depth"></label>
                <input id="braille_spaces_depth" class="text_pole" type="number" min="0" step="1">
                <label class="checkbox_label" for="braille_spaces_whole_chat">
                    <input id="braille_spaces_whole_chat" type="checkbox">
                    <span>Whole chat history (ignores N)</span>
                </label>
                <label class="checkbox_label" for="braille_spaces_world_info">
                    <input id="braille_spaces_world_info" type="checkbox">
                    <span>World Info entries</span>
                </label>
                <small>Only the outgoing Chat Completion prompt is changed, after World Info scanning. Stored chat and lorebooks stay untouched. N = 0 leaves chat messages unchanged.</small>
            </div>
        </div>
    </div>`;

    $('#extensions_settings2').append(html);

    const depthInput = $('#braille_spaces_depth');
    const updateDepthLabel = () => {
        $('#braille_spaces_depth_label').text(settings.characterOnly
            ? 'Last N character messages sent with braille spaces'
            : 'Last N chat messages sent with braille spaces');
    };

    $('#braille_spaces_enabled')
        .prop('checked', settings.enabled)
        .on('input', function () {
            settings.enabled = !!$(this).prop('checked');
            saveSettingsDebounced();
        });

    $('#braille_spaces_character_only')
        .prop('checked', settings.characterOnly)
        .on('input', function () {
            settings.characterOnly = !!$(this).prop('checked');
            updateDepthLabel();
            saveSettingsDebounced();
        });
    updateDepthLabel();

    depthInput
        .val(settings.depth)
        .prop('disabled', settings.wholeChat)
        .on('input', function () {
            settings.depth = Math.max(0, Math.trunc(Number($(this).val())) || 0);
            saveSettingsDebounced();
        });

    $('#braille_spaces_whole_chat')
        .prop('checked', settings.wholeChat)
        .on('input', function () {
            settings.wholeChat = !!$(this).prop('checked');
            depthInput.prop('disabled', settings.wholeChat);
            saveSettingsDebounced();
        });

    $('#braille_spaces_world_info')
        .prop('checked', settings.worldInfo)
        .on('input', function () {
            settings.worldInfo = !!$(this).prop('checked');
            saveSettingsDebounced();
        });
}

eventSource.on(eventTypes.WORLDINFO_SCAN_DONE, onWorldInfoScanDone);
eventSource.on(eventTypes.GENERATION_STOPPED, () => { markNextWorldInfoScan = false; });
// Registered last so it runs after NoAss rebuilds the prompt from the marked texts.
eventSource.makeLast(eventTypes.CHAT_COMPLETION_PROMPT_READY, onPromptReady);

jQuery(() => {
    renderSettings();
});
