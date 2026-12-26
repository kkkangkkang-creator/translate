// Bound the review queue, including dismissed patterns. Never retain messages.
export const threshold = 3;
const limit = 40;
const word = /[\p{L}\p{M}\p{N}_]/u;
const cjk = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const tokens = /[\p{L}\p{M}\p{N}_]+|[^\s]/gu;

// Treat punctuation as literal text. In auto mode an attached Korean particle
// must not prevent a name from matching, even if the name is written in Latin.
export function matchesTerm(text, term, mode = 'auto') {
    if (!term) return false;
    const part = mode === 'part';
    const strict = mode === 'word';
    const boundary = ch => !ch || !word.test(ch) || (!strict && cjk.test(ch));
    const left = word.test(term[0]) && (strict || !cjk.test(term[0]));
    const right = word.test(term.at(-1)) && (strict || !cjk.test(term.at(-1)));
    for (let i = text.indexOf(term); i !== -1; i = text.indexOf(term, i + 1)) {
        if (part || ((!left || boundary(text[i-1])) && (!right || boundary(text[i+term.length])))) return true;
    }
    return false;
}

// Only infer one short substitution. Whole rewrites, removals, and formatting
// changes are not evidence of a preferred term.
export function substitution(before, after) {
    if (!before || !after || before === after || Math.max(before.length, after.length) > 60000) return;
    const a = before.match(tokens) || [], b = after.match(tokens) || [];
    let i = 0, x = a.length, y = b.length;
    while (i < x && a[i] === b[i]) i++;
    while (x > i && y > i && a[x-1] === b[y-1]) { x--; y--; }
    if (x === i || y === i) return;
    // Several identical replacements in a single save count only once.
    if (x === y && x - i > 1 && a.slice(i,x).some((s,j) => s === b[i+j])) {
        let change;
        for (let j = i; j < x; j++) {
            if (a[j] === b[j]) continue;
            const item = substitution(a[j], b[j]);
            if (!item || (change && (change.from !== item.from || change.to !== item.to))) return;
            change = item;
        }
        return change;
    }
    if (x-i > 4 || y-i > 4) return;
    const old = a.slice(i,x), next = b.slice(i,y);
    if ([...old, ...next].some(s => !word.test(s)) || old.some(s => next.includes(s))) return;
    // Strip only a shared particle or corresponding allomorphs, never an
    // arbitrary common suffix of two different names.
    const endings = [['에서'], ['에게'], ['으로','로'], ['을','를'], ['은','는'], ['이','가'], ['과','와'], ['의'], ['도'], ['에']];
    for (const pair of endings) {
        const suffix = s => pair.find(p => s.endsWith(p) && s.length > p.length && /[가-힣]/.test(s));
        const left = suffix(old.at(-1)), right = suffix(next.at(-1));
        if (!left || !right) continue;
        old[old.length-1] = old.at(-1).slice(0,-left.length);
        next[next.length-1] = next.at(-1).slice(0,-right.length);
        break;
    }
    const from = old.join(' '), to = next.join(' ');
    if (from === to || Math.max(from.length,to.length) > 32 || ![from,to].every(s => /\p{L}/u.test(s))) return;
    return { from, to };
}

function fingerprint(value) {
    let n = 2166136261;
    for (let i = 0; i < value.length; i++) n = Math.imul(n ^ value.charCodeAt(i), 16777619);
    return (n >>> 0).toString(36);
}

// Intersect possible proper names across the three originals. Keep only
// bounded, opaque comparison values until a single reviewable candidate remains.
function sourceHint(entry, original, before, after) {
    let offset = 0;
    while (before[offset] === after[offset] && offset < before.length) offset++;
    const lines = original.split('\n');
    const line = lines.length === before.split('\n').length
        ? lines[before.slice(0, offset).split('\n').length - 1] : original;
    const names = new Map();
    for (const [name] of line.matchAll(/\b[A-Z][a-zA-Z-]{1,31}\b/g)) {
        if (/^(The|This|That|He|She|It|They|You|We|His|Her|My|And|But|In|As|At|On|An|When|Then|With|What|How|No|Yes|For|To|From|If|Is|Are|Do|Did|Your|There|Here)$/.test(name)) continue;
        names.set(fingerprint(name), name);
        if (names.size > 12) { names.clear(); break; }
    }
    entry.hints = (entry.hints ?? [...names.keys()]).filter(n => names.has(n));
    if (entry.seen.length === threshold) {
        if (entry.hints.length === 1) entry.hint = names.get(entry.hints[0]);
        delete entry.hints;
    }
}

export function rememberEdit(profile, ctx, message, original, before, after) {
    if (profile.learnEdits === false || message.is_user || message.is_system) return false;
    const change = substitution(before, after);
    if (!change) return false;
    const { from, to } = change;
    const date = message.send_date;
    const identity = date == null || date === '' ? ctx.chat.indexOf(message) : date;
    const id = fingerprint(JSON.stringify([ctx.chatId ?? ctx.getCurrentChatId?.(), identity]));
    const list = profile.corrections ??= [];
    const index = list.findIndex(c => c.from === from && c.to === to);
    const entry = list[index] ?? { from, to, seen: [] };
    if (entry.dismissed || entry.seen.includes(id) || entry.seen.length >= threshold) return false;
    // Prefer a literal source over an inferred name at review time.
    const literal = matchesTerm(original.toLowerCase(), from.toLowerCase());
    entry.literal = (entry.literal ?? true) && literal;
    entry.seen.push(id);
    sourceHint(entry, original, before, after);
    if (index >= 0) list.splice(index, 1);
    list.unshift(entry);
    if (list.length > limit) list.length = limit;
    return true;
}

export function savedTranslation(message, original) {
    const extra = message?.extra;
    if (!original || extra?.original_text_for_translation !== original) return;
    const saved = extra.original_translation_backup || extra.display_text;
    if (typeof saved === 'string' && saved.trim() && !/class=["'](?:llm-translator-details |translated_text mode-unfolded)/.test(saved)) return saved;
}

// Persist just the translation fields, never a snapshot of another extension's
// metadata, and never put a temporary "show original" view in a swipe.
export function syncTranslation(message) {
    const index = message.swipe_id ?? 0;
    if (!message.swipes || message.swipes[index] !== message.mes) return;
    const info = (message.swipe_info ??= [])[index] ??= {};
    if (info.extra === message.extra) return;
    const source = message.extra;
    const dest = info.extra ??= {};
    for (const field of ['display_text', 'lltVariant', 'original_text_for_translation']) {
        if (source[field] === undefined) delete dest[field];
        else dest[field] = source[field];
    }
    delete dest.original_translation_backup;
    if (source.original_translation_backup) dest.display_text = source.original_translation_backup;
}

// QuickActions 2.3 silently sets display_text (or the backup while the original
// is shown). Its popup resolves after closing. Observe only that editor, never
// poll chat history or infer edits from arbitrary rendering/translation events.
export function watchQuickEdits(getContext, onChange) {
    let selectedId;
    const watching = new WeakSet();
    document.addEventListener('selectionchange', () => {
        const sel = document.getSelection();
        if (!sel?.rangeCount || sel.isCollapsed) return;
        const node = sel.getRangeAt(0).startContainer;
        const el = node.nodeType === 1 ? node : node.parentElement;
        const row = el?.closest('#chat .mes .mes_text')?.closest('[mesid]');
        if (row) selectedId = Number(row.getAttribute('mesid'));
    });
    function watch(event) {
        const dialog = event.target.closest?.('dialog');
        if (!dialog || watching.has(dialog) || selectedId == null) return;
        const edit = dialog.querySelector('.stqa_edit_mode');
        if (!edit && !dialog.querySelector('.stqa_delete_confirm')) return;
        const id = selectedId;
        const ctx = getContext();
        const message = ctx.chat[id];
        const original = message?.extra?.original_text_for_translation;
        const before = savedTranslation(message, original);
        if (!before) return;
        watching.add(dialog);
        const swipe = message.swipe_id, source = message.mes;
        const chatId = ctx.chatId, variant = message.extra.lltVariant;
        const observer = new MutationObserver(() => {
            if (!dialog.open || !dialog.isConnected) finish();
        });
        function finish() {
            if (!watching.delete(dialog)) return;
            observer.disconnect();
            dialog.removeEventListener('close', finish);
            setTimeout(() => {
                const current = getContext();
                if (current.chatId !== chatId || current.chat[id] !== message || message.swipe_id !== swipe ||
                    variant !== message.extra?.lltVariant) return;
                const key = message.extra?.original_text_for_translation;
                const after = savedTranslation(message, key);
                if (!after || (original === key && before === after)) return;
                const learn = !!edit && source === message.mes && key === original;
                onChange(message, key, before, after, learn);
            }, 0);
        }
        dialog.addEventListener('close', finish);
        observer.observe(dialog, { attributes: true, attributeFilter: ['open'] });
        observer.observe(dialog.parentElement, { childList: true });
    }
    document.addEventListener('focusin', watch, true);
    document.addEventListener('click', watch, true);
}
