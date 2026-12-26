// Keep private translation preferences separate from portable model presets.
const RULES = 'character_rule_prompts';
const PROFILES = 'translationProfiles';
const COMMON = 'translationGlossary';
const CHAT_RULE = 'llmRulePrompt';
const CHAT_SWITCH = 'llmRuleEnabled';

export function modelSettings(settings) {
    const copy = { ...settings };
    for (const key of [RULES, PROFILES, COMMON, 'presets', 'customPrompts',
        'translation_display_mode', 'force_sequential_matching', 'user_no_fold_regexes']) {
        delete copy[key];
    }
    return copy;
}

export function replaceModelSettings(settings, incoming) {
    for (const key of Object.keys(modelSettings(settings))) delete settings[key];
    Object.assign(settings, modelSettings(incoming));
}

export function characterKey(ctx) {
    if (ctx?.groupId != null && ctx.groupId !== '') return 'group:' + ctx.groupId;
    const char = ctx?.characters?.[ctx.characterId];
    const id = char?.avatar || char?.name;
    return id ? 'char:' + id : null;
}

function read(settings, ctx) {
    const key = characterKey(ctx);
    const profile = key && settings[PROFILES]?.[key] || {};
    const meta = key && ctx.chatMetadata || {};
    return {
        key, profile,
        character: { text: key && settings[RULES]?.[key] || '', enabled: profile.rulesEnabled !== false },
        chat: { text: meta[CHAT_RULE] || '', enabled: meta[CHAT_SWITCH] !== false },
        voice: { text: profile.voice || '', enabled: profile.voiceEnabled !== false },
        common: settings[COMMON] || {},
        local: profile.glossary || {},
    };
}

function termMap(book) {
    const map = new Map();
    for (const row of book.rows || []) {
        const source = row.source.trim();
        const target = row.target.trim();
        if (source && target) map.set(source.toLowerCase(), [source, target]);
    }
    return map;
}

export function instructions(settings, ctx, text, input = false) {
    const { character, chat, voice, common, local } = read(settings, ctx);
    const parts = [];
    if (!input) {
        if (character.enabled && character.text.trim()) parts.push('[Character Rules]\n' + character.text.trim());
        if (voice.enabled && voice.text.trim()) {
            parts.push('[Character voice — use only for this character’s dialogue, never for narration or other speakers]\n'
                + (ctx.groupId != null && ctx.groupId !== '' ? '' : (ctx.characters?.[ctx.characterId]?.name || '') + '\n')
                + voice.text.trim());
        }
        if (chat.enabled && chat.text.trim()) parts.push('[Chat Rules — take priority over character rules]\n' + chat.text.trim());
    }
    const merged = new Map();
    for (const book of [common, local]) {
        if (book.enabled !== false) for (const [id, pair] of termMap(book)) merged.set(id, pair);
    }
    const haystack = text.toLowerCase();
    const pairs = [...merged.values()].map(([a, b]) => input ? [b, a] : [a, b])
        .filter(([from]) => haystack.includes(from.toLowerCase()))
        .sort(([a], [b]) => b.length - a.length);
    if (pairs.length) parts.push('[Glossary — use these source/target pairs where relevant, preferring longer matches]\n' + JSON.stringify(pairs));
    return parts.join('\n\n');
}

// Short, non-security cache identifier. Do not copy prompt text into chat metadata.
export function variantFor(settings, ctx, source) {
    const rules = instructions(settings, ctx, source);
    const state = read(settings, ctx);
    if (!rules && !state.character.text && !state.chat.text && !state.voice.text) return '';
    const value = JSON.stringify([state.key, ctx.chatId, rules]);
    let a = 5381, b = 2166136261;
    for (let i = 0; i < value.length; i++) {
        a = Math.imul(a, 33) ^ value.charCodeAt(i);
        b = Math.imul(b ^ value.charCodeAt(i), 16777619);
    }
    return (a >>> 0).toString(36) + '-' + (b >>> 0).toString(36);
}

export function mountPreferences(root, settings, getContext, saveSettings, saveMetadata, popup, types) {
    const find = selector => root.querySelector(selector);
    const tabs = [...root.querySelectorAll('[data-llt-tab]')];
    for (const tab of tabs) {
        tab.onclick = () => {
            for (const item of tabs) {
                item.setAttribute('aria-pressed', String(item === tab));
                find('#' + item.getAttribute('aria-controls')).hidden = item !== tab;
            }
        };
    }
    const scopeId = () => JSON.stringify([characterKey(getContext()), getContext().chatId]);
    let current, generation = 0;
    function valid() {
        if (current === scopeId()) return true;
        refresh();
        return false;
    }
    function profile() {
        const key = characterKey(getContext());
        if (!settings[PROFILES]) settings[PROFILES] = {};
        if (!settings[PROFILES][key]) settings[PROFILES][key] = {};
        return settings[PROFILES][key];
    }
    function write(kind, text, enabled) {
        if (!valid() || !characterKey(getContext())) return;
        if (kind === 'chat') {
            const meta = getContext().chatMetadata;
            if (!meta) return;
            meta[CHAT_RULE] = text;
            meta[CHAT_SWITCH] = enabled;
            saveMetadata();
        } else {
            if (kind === 'character') {
                if (!settings[RULES]) settings[RULES] = {};
                settings[RULES][characterKey(getContext())] = text;
                profile().rulesEnabled = enabled;
            } else {
                profile().voice = text;
                profile().voiceEnabled = enabled;
            }
            saveSettings();
        }
    }

    function renderRule(panel, state) {
        const kind = panel.dataset.lltRule;
        const editor = panel.querySelector('textarea');
        const toggle = panel.querySelector('input');
        const select = panel.querySelector('select');
        const { text, enabled } = state[kind];
        panel.disabled = !state.key || (kind === 'chat' && !getContext().chatMetadata);
        editor.value = text;
        toggle.checked = enabled;
        let previousName = '';
        function sync() {
            panel.classList.toggle('llt-off', !toggle.checked);
            const match = list.find(p => p.text === editor.value && p.enabled === toggle.checked);
            if (select) {
                select.value = match?.name || '';
                if (match) previousName = match.name;
                panel.querySelector('[data-remove]').disabled = !match;
            }
        }
        const list = state.profile.presets?.[kind] || [];
        if (select) {
            select.textContent = '';
            select.append(new Option('직접 입력', ''), ...list.map(p => new Option(p.name, p.name)));
            const version = generation;
            const snapshot = () => ({ text: editor.value, enabled: toggle.checked });
            const store = entries => {
                const owner = profile();
                if (!owner.presets) owner.presets = {};
                const presets = owner.presets;
                presets[kind] = entries;
                saveSettings();
                renderRule(panel, read(settings, getContext()));
            };
            select.onchange = async () => {
                const item = list.find(p => p.name === select.value);
                if (!valid()) return;
                if (!item) {
                    previousName = '';
                    panel.querySelector('[data-remove]').disabled = true;
                    editor.focus();
                    return;
                }
                const before = snapshot();
                if (before.text.trim() && !list.some(p => p.text === before.text && p.enabled === before.enabled)
                    && !await popup('직접 입력한 규칙을 선택한 프리셋으로 바꿀까?', types.CONFIRM)) {
                    if (version === generation) sync();
                    return;
                }
                if (version !== generation || !valid()) return;
                editor.value = item.text;
                toggle.checked = item.enabled;
                write(kind, item.text, item.enabled);
                sync();
            };
            panel.querySelector('[data-save]').onclick = async function () {
                if (!editor.value.trim()) return toastr.warning('먼저 규칙을 입력해 줘.');
                const value = snapshot();
                const name = await popup('규칙 프리셋 이름', types.INPUT, select.value || previousName);
                if (typeof name !== 'string' || !name.trim() || version !== generation || !valid()) return;
                const item = { name: name.trim(), ...value };
                const index = list.findIndex(p => p.name === item.name);
                const next = [...list];
                if (index >= 0) {
                    if (!await popup('같은 이름의 규칙 프리셋을 덮어쓸까?', types.CONFIRM)) return;
                    next[index] = item;
                } else next.push(item);
                if (version !== generation || !valid()) return;
                store(next);
                select.value = item.name;
                this.focus({ preventScroll: true });
                toastr.success('규칙 프리셋을 저장했어.');
            };
            panel.querySelector('[data-remove]').onclick = async () => {
                const name = select.value;
                if (!name) return toastr.info('삭제할 프리셋을 먼저 선택해 줘.');
                if (await popup('선택한 프리셋을 삭제할까? 적용 중인 규칙은 그대로 남아.', types.CONFIRM)
                    && version === generation && valid()) store(list.filter(p => p.name !== name));
            };
        }
        sync();
        editor.oninput = toggle.onchange = () => {
            write(kind, editor.value, toggle.checked);
            sync();
        };
    }

    function renderBook(panel, state) {
        const kind = panel.dataset.lltBook;
        const toggle = panel.querySelector('input[type=checkbox]');
        const holder = panel.querySelector('[data-rows]');
        const count = panel.querySelector('output');
        const book = state[kind];
        const rows = (book.rows || []).map(row => ({ ...row }));
        panel.disabled = kind === 'local' && !state.key;
        toggle.checked = book.enabled !== false;
        function report() {
            const size = termMap({ rows }).size;
            const complete = rows.filter(row => row.source.trim() && row.target.trim()).length;
            count.textContent = size + '개' + (complete > size ? ' · 중복은 마지막 항목 적용' : '')
                + (complete < rows.length ? ' · 미완성 항목 제외' : '');
            panel.classList.toggle('llt-off', !toggle.checked);
        }
        function commit() {
            if (!valid() || panel.disabled) return;
            const value = { enabled: toggle.checked, rows };
            if (kind === 'common') settings[COMMON] = value;
            else profile().glossary = value;
            report();
            saveSettings();
        }
        function draw() {
            holder.textContent = '';
            for (const [i, row] of rows.entries()) {
                const el = find('#llt-term').content.firstElementChild.cloneNode(true);
                for (const field of el.querySelectorAll('input')) {
                    field.value = row[field.name];
                    field.setAttribute('aria-label', (i + 1) + '번 ' + field.placeholder);
                    field.oninput = () => {
                        row[field.name] = field.value;
                        commit();
                    };
                }
                el.querySelector('button').setAttribute('aria-label', (i + 1) + '번 용어 삭제');
                el.querySelector('button').onclick = async () => {
                    const version = generation;
                    if ((row.source || row.target) && !await popup('이 용어를 삭제할까?', types.CONFIRM)) return;
                    if (version !== generation || !valid()) return;
                    rows.splice(i, 1);
                    commit();
                    draw();
                    (holder.children[i]?.querySelector('input') || panel.querySelector('[data-add]')).focus();
                };
                holder.append(el);
            }
            report();
        }
        toggle.onchange = commit;
        panel.querySelector('[data-add]').onclick = () => {
            if (!valid()) return;
            rows.push({source: '', target: ''});
            draw();
            holder.lastElementChild.querySelector('input').focus();
        };
        draw();
    }

    function refresh() {
        generation++;
        current = scopeId();
        const ctx = getContext();
        const state = read(settings, ctx);
        const group = state.key?.startsWith('group:');
        const name = group ? ctx.groups?.find(g => String(g.id) === String(ctx.groupId))?.name || '그룹'
            : ctx.characters?.[ctx.characterId]?.name;
        find('#llt-scope').textContent = state.key ? [name, ctx.chatId].filter(Boolean).join('  /  ') : '캐릭터를 선택해 줘';
        root.querySelectorAll('[data-llt-rule]').forEach(panel => renderRule(panel, state));
        root.querySelectorAll('[data-llt-book]').forEach(panel => renderBook(panel, state));
    }
    root.querySelectorAll('[data-expand]').forEach(button => {
        button.onclick = async () => {
            const version = generation;
            const editor = button.closest('fieldset').querySelector('textarea');
            const wrapper = document.createElement('div');
            wrapper.className = 'llt-editor';
            const expanded = document.createElement('textarea');
            expanded.className = 'text_pole';
            expanded.value = editor.value;
            expanded.setAttribute('aria-label', button.title);
            expanded.oninput = () => {
                if (version !== generation || !valid()) return;
                editor.value = expanded.value;
                editor.dispatchEvent(new Event('input', { bubbles: true }));
            };
            wrapper.append(expanded);
            try { await popup(wrapper, types.TEXT, '', { wide: true, large: true }); }
            finally { button.focus({ preventScroll: true }); }
        };
    });
    return refresh;
}
