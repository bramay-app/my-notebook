var notes = {
    // "Chapter1":["c1 page1","c1 page2","c1 page3"],
    // "Chapter2":[],
}
var activeNote = "";
var activePage = "";

const NOTES_INDEX_KEY = "notes_index";
const FILE_KEY_PREFIX = "note_file_";

const sidebar = document.querySelector('.side-nev');
sidebar.addEventListener('input', function(event) {
    if (event.target && event.target.matches('input[type="text"]')) {
        const input = event.target;
        const regex = /[^a-zA-Z0-9 ]/g;
        if (regex.test(input.value)) {
            input.value = input.value.replace(regex, '');
            showToast("Please do not use special Special characters.", "danger");
        }
    }
});

function showToast(message, type = 'success') {
    const toastEl = document.getElementById('liveToast');
    const toastBody = document.getElementById('toastBody');
    toastBody.innerText = message;
    toastEl.classList.remove('text-bg-success', 'text-bg-danger', 'text-bg-warning', 'text-bg-info');
    toastEl.classList.add(`text-bg-${type}`);
    const toast = new bootstrap.Toast(toastEl, {
        delay: 2500, // 2.5 seconds
        autohide: true
    });
    toast.show();
}

/* ---------------------- storage helpers ----------------------
   Note data lives in IndexedDB (see storage.js) — same keys, same payload
   shape as the old localStorage version, but every helper is now async.
   Old localStorage data is migrated on first load; if IndexedDB cannot be
   opened, storage.js transparently keeps using localStorage instead. */

/* Safety net: storage.js loads before this file, but a stale cached index.html
   (no storage.js tag) paired with a fresh app.js must not break every read —
   degrade to plain localStorage exactly as storage.js does, so data keeps
   flowing and migrates automatically once both files are in sync again. */
if (typeof window.stGet !== 'function') {
    const lsWrite = function(k, v) {
        try { localStorage.setItem(k, String(v)); return Promise.resolve(true); }
        catch (e) { console.error('Failed to store "' + k + '"', e); return Promise.resolve(false); }
    };
    window.stReady = function() { return Promise.resolve('ls'); };
    window.stGet = function(k) { try { return Promise.resolve(localStorage.getItem(k)); } catch (e) { return Promise.resolve(null); } };
    window.stSet = lsWrite;
    window.stRemove = function(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } return Promise.resolve(); };
    window.stEntries = function(prefix) {
        const out = {};
        try {
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (k && (prefix ? k.indexOf(prefix) === 0 : (k === 'notes_index' || k === 'recent_files' || k.indexOf('note_file_') === 0))) {
                    out[k] = localStorage.getItem(k);
                }
            }
        } catch (e) { /* ignore */ }
        return Promise.resolve(out);
    };
    window.stBatch = function(sets, removes) {
        try {
            Object.keys(sets || {}).forEach(function(k) { localStorage.setItem(k, String(sets[k])); });
            (removes || []).forEach(function(k) { localStorage.removeItem(k); });
            return Promise.resolve(true);
        } catch (e) { console.error('Failed to write storage batch', e); return Promise.resolve(false); }
    };
    window.stMode = function() { return 'ls'; };
    // Scope APIs: a stale cache has no per-account storage, so the app runs
    // as one always-signed-out notebook — reads/writes stay consistent.
    window.stGetScope = function() { return ''; };
    window.stSetScope = function(next) { return Promise.resolve(next || ''); };
    console.warn('[storage] storage.js missing or broken — falling back to localStorage');
}

function fileKey(ttl, pageName) {
    return `${FILE_KEY_PREFIX}${ttl}__${pageName}`;
}

async function loadNotesFromStorage() {
    try {
        const raw = await stGet(NOTES_INDEX_KEY);
        return raw ? JSON.parse(raw) : {};
    } catch (e) {
        console.error('Failed to load notes index', e);
        return {};
    }
}

async function saveNotesToStorage() {
    try {
        const ok = await stSet(NOTES_INDEX_KEY, JSON.stringify(notes));
        if (!ok) return false;
        if (typeof gsMarkChange === 'function') gsMarkChange(NOTES_INDEX_KEY); // merge: newest change wins
        if (typeof scheduleSync === 'function') scheduleSync(); // Google Drive auto-sync
        return true;
    } catch (e) {
        console.error('Failed to save notes index', e);
        return false;
    }
}

async function saveFileToStorage(ttl, pageName, text) {
    try {
        const ok = await stSet(fileKey(ttl, pageName), JSON.stringify({
            note_name: ttl,
            page_name: pageName,
            text_note: text
        }));
        if (!ok) return false;
        if (typeof gsMarkChange === 'function') gsMarkChange(fileKey(ttl, pageName)); // merge: newest edit wins
        if (typeof scheduleSync === 'function') scheduleSync(); // Google Drive auto-sync
        return true;
    } catch (e) {
        console.error('Failed to save file data', e);
        return false;
    }
}

async function getFileFromStorage(ttl, pageName) {
    try {
        const raw = await stGet(fileKey(ttl, pageName));
        return raw ? JSON.parse(raw) : {};
    } catch (e) {
        console.error('Failed to read file data', e);
        return {};
    }
}

async function deleteFileFromStorage(ttl, pageName) {
    const key = fileKey(ttl, pageName);
    await stRemove(key);
    if (typeof gsMarkChange === 'function') gsMarkChange(key); // deletions are merged too
}

/* Persist unsaved editor text before a PWA update reloads the page, and
   before google-sync.js swaps the account scope (the open note may belong
   to a set that is about to be swapped out). The write is async (IndexedDB),
   so the promise is exposed for pwa-update.js and google-sync.js to await —
   otherwise the reload/switch could kill the write mid-flight. */
window.flushOpenEditor = function() {
    try {
        const saveBtn = document.getElementById('saveNote');
        if (!saveBtn || !editorEnabled()) return Promise.resolve(false); // no editable file open
        if (saveBtn.textContent.trim() !== 'Save') return Promise.resolve(false); // "Edit"/empty = nothing unsaved
        if (!activeNote || !activePage) return Promise.resolve(false);
        if (editorEmpty()) return Promise.resolve(false);
        return saveFileToStorage(activeNote, activePage, editorHTML());
    } catch (e) {
        console.error('Failed to save unsaved editor text', e);
        return Promise.resolve(false);
    }
};

window.addEventListener('pwa:before-reload', function() {
    try {
        window.__pwaFlush = window.flushOpenEditor();
    } catch (e) {
        console.error('Failed to save before update reload', e);
    }
});

/* ---------------------- Quill rich-text editor ----------------------
   Replaces the old plain <textarea id="fileText">. New saves are HTML, but
   old plain-text notes still open: editorLoad() sniffs the format on open
   (plain text → one Quill line per \n, HTML → pasted as markup).
   Toolbar formats: https://quilljs.com/docs/formats */
var quill = null;

const EDITOR_FORMATS = ['font', 'size', 'fontsize', 'header', 'bold', 'italic', 'underline', 'strike',
    'color', 'background', 'script', 'list', 'indent', 'blockquote', 'code-block',
    'direction', 'align', 'link', 'formula'];

/* Numeric font sizes (Google Docs / MS Office style) for the size picker.
   Quill's built-in `size` format only knows small/large/huge, so the toolbar's
   size <select> (class ql-fontsize) uses a second format, `fontsize`, that
   writes a plain inline font-size. `size` stays registered and in
   EDITOR_FORMATS so existing notes keep rendering exactly as before — only
   the picker becomes numeric. Values carry px because that is how an inline
   font-size serialises (the same convention as Quill's own style/size);
   16px equals the editor's 1rem base, which is why the option marked
   "selected" is the default row: picking it clears the inline size. */
const FONT_SIZES = ['8px', '9px', '10px', '11px', '12px', '14px', '16px',
    '18px', '20px', '22px', '24px', '26px', '28px', '36px', '48px', '72px'];

function registerFontSizes() {
    if (typeof Quill === 'undefined') return;
    try {
        const Parchment = Quill.import('parchment');
        const FontSize = new Parchment.StyleAttributor('fontsize', 'font-size', {
            scope: Parchment.Scope.INLINE_ATTRIBUTE,
            whitelist: FONT_SIZES.slice()
        });
        // Slash path (not dotted): Quill.register only forwards "formats/…"
        // paths to the Parchment registry the toolbar queries.
        Quill.register('formats/fontsize', FontSize);
    } catch (e) {
        console.warn('Numeric font sizes could not be registered', e);
    }
}
registerFontSizes();

function initEditor() {
    const el = document.getElementById('fileText');
    if (!el || typeof Quill === 'undefined') {
        if (el) el.textContent = 'The rich editor failed to load — your notes are still safe.';
        return;
    }
    quill = new Quill('#fileText', {
        theme: 'snow',
        placeholder: 'Start writing…',
        modules: { toolbar: '#toolbar-container' },
        formats: EDITOR_FORMATS
    });

    /* Mobile IME fix: an on-screen keyboard paints its composing characters
       straight into the DOM while Quill batches changes until compositionend,
       so "ql-blank" (which draws the "Start writing…" placeholder) stayed on
       top of the first letters typed. Remove ql-blank the moment any input or
       composition begins, and re-sync it against the actual text afterwards so
       the placeholder never overlaps typed characters — and comes back when the
       editor is genuinely empty (e.g. a cancelled composition). */
    const root = quill.root;
    const resyncBlank = () => root.classList.toggle('ql-blank', quill.getText().trim() === '');
    root.addEventListener('compositionstart', () => root.classList.remove('ql-blank'));
    root.addEventListener('beforeinput', () => root.classList.remove('ql-blank'));
    root.addEventListener('compositionend', () => setTimeout(resyncBlank, 0));
    root.addEventListener('focus', resyncBlank);

    editorEnable(false); // starts read-only with the toolbar hidden
}

/* Helpers used everywhere a textarea used to be touched (.val()/.disabled
   no longer apply to the Quill container), including from google-sync.js.
   This is also the single place that decides whether the toolbar is shown:
   it belongs to edit mode only, reading a note keeps just title + content. */
function editorEnable(on) {
    if (!quill) return;
    quill.enable(!!on);
    // The toolbar lives inside .editor-box above the editor, so hiding it in
    // read mode simply leaves the editor filling the box on its own.
    const bar = document.getElementById('toolbar-container');
    if (bar) bar.style.display = on ? '' : 'none';
}
function editorEnabled() { return quill ? quill.isEnabled() : false; }
function editorClear() { if (quill) quill.setText(''); }
function editorEmpty() { return quill ? quill.getText().trim() === '' : true; }
function editorHTML() { return quill ? quill.root.innerHTML : ''; }

/* Old notes are plain text (\n = line break), rich notes are HTML. Only
   treat content as HTML when it clearly starts with (or contains) a markup
   tag, so ordinary text with "<" or ">" is never mangled. */
const NOTE_HTML_RE = /^\s*<(?:p|div|br|h[1-6]|ol|ul|li|blockquote|pre|code|strong|em|u|s|strike|a|span|table)\b|<\/(?:p|li|div|h[1-6]|blockquote|pre|ol|ul)>/i;

function editorLoad(content) {
    if (!quill) return;
    content = (content == null) ? '' : String(content);
    if (NOTE_HTML_RE.test(content)) {
        quill.clipboard.dangerouslyPasteHTML(content);
    } else {
        quill.setText(content); // plain text → one Quill line per \n
    }
    // Opening a note must not be undoable into nothing: first Ctrl+Z keeps the note
    try {
        if (quill.history && typeof quill.history.clear === 'function') quill.history.clear();
    } catch (e) { /* older builds without history.clear() */ }
}

/* -------------------------------------------------------------------- */

$(document).ready(async function() {
    initEditor();
    notes = await loadNotesFromStorage();
    showIndex();

    // "My-NoTeBoOk" headings (mobile top bar + sidebar) work as a Home button
    document.querySelectorAll('.home-title').forEach(function(el) {
        el.addEventListener('click', goHome);
        el.addEventListener('keydown', function(e) {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                goHome();
            }
        });
    });

    // Home screen shortcut: open the sidebar on phones and start a new note
    $('#homeNewNote').on('click', function() {
        openSidebar();
        $('#newNote').trigger('click');
        $('#newNoteTitle').trigger('focus');
    });

    // Keep the home-screen hint in sync when crossing the phone/desktop breakpoint
    const phoneMq = window.matchMedia('(max-width: 767.98px)');
    if (phoneMq.addEventListener) phoneMq.addEventListener('change', updateHomeScreen);
    else if (phoneMq.addListener) phoneMq.addListener(updateHomeScreen);
});

async function updateIndex(type) {
    const ok = await saveNotesToStorage();
    if (ok) {
        let msg = (type == 'note') ? 'New Notebook created.' : 'New Note created.';
        showToast(msg, 'success');
    }else{
        showToast('Something went wrong.', 'danger');
    }
}

$('#newNote').click(function() {
    $('#newNoteTitle, #newNoteAdd').show();
});

$('#newNoteTitle').on('blur', function() {
    let newNote = ($('#newNoteTitle').val()).replaceAll(" ", "-");
    if (newNote != '') {
        if (notes[newNote] == undefined) {
            notes = { [newNote]: [], ...notes }; // new note appears on top of the list
            updateIndex('note');
            showIndex();
        }else {
            showToast('Notebook title already exist.', 'danger');
        }
        $('#newNoteTitle').val('');
    }
    $('#newNoteTitle, #newNoteAdd').hide();
});

// Pressing Enter in the "new notebook" / "new note" inputs creates it,
// doing exactly the same work as the blur handlers below
$(document).on('keydown', '#newNoteTitle, .new-file-input', function(e) {
    if (e.key === 'Enter') {
        e.preventDefault();
        this.blur(); // fires the existing onblur / jQuery blur logic
    }
});

// "Add" button next to the input does the same work as blur / Enter
$('#newNoteAdd').on('click', function() {
    $('#newNoteTitle').trigger('blur');
});

function showIndex() {
    let html = ``;
    $.each(notes, function(titles, pages) {
        let pagelist = `<button type="button" onclick="showNewFileInput('${titles}')" id="newFile-${titles}" class="btn btn-outline-primary btn-sm ${titles} m-1">+Note</button>
                        <div class="input-group input-group-sm">
                            <input onblur="createFile('${titles}')" id="newFileTitle-${titles}" type="text" class="form-control input-group-sm hide ${titles} new-file-input" placeholder="Note Name" maxlength="60">
                            <button type="button" id="newFileAdd-${titles}" class="btn btn-sm btn-outline-primary hide" onclick="createFile('${titles}')">Add</button>
                        </div>`;
        $.each(pages, function(key, pageName) {
            pagelist += `<button onclick="selectFile('${titles}','${key}')" id="${titles}-${key}" type="button" class="${(pageName == activePage && titles == activeNote) ? 'active-file' : ''} select-file list-group-item list-group-item-action btn-sm border-0">
                            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" class="bi bi-file-earmark-text me-1" viewBox="0 0 16 16">
                                <path d="M5.5 7a.5.5 0 0 0 0 1h5a.5.5 0 0 0 0-1zM5 9.5a.5.5 0 0 1 .5-.5h5a.5.5 0 0 1 0 1h-5a.5.5 0 0 1-.5-.5m0 2a.5.5 0 0 1 .5-.5h2a.5.5 0 0 1 0 1h-2a.5.5 0 0 1-.5-.5"/>
                                <path d="M9.5 0H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V4.5zm0 1v2A1.5 1.5 0 0 0 11 4.5h2V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1z"/>
                            </svg>
                            ${pageName.replaceAll("-", " ")}
                            <span onclick="toggleRowMenu(event, '${titles}','${key}')" class="row-action-btn float-end text-secondary ms-1" title="More actions">
                                <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" class="bi bi-three-dots-vertical" viewBox="0 0 16 16">
                                <path d="M9.5 13a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0m0-5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0m0-5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0"/></svg>
                            </span>
                        </button>`;
        })
        html += `<div class="list-group mb-1">
                    <button onclick="selectNotee('${titles}')" id="${titles}-btn" type="button" class="${(titles == activeNote) ? 'active-note-btn' : ''} select-note-btn list-group-item list-group-item-action btn-sm" aria-current="true">
                        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" class="bi bi-journals" viewBox="0 0 16 16">
                            <path d="M5 0h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2 2 2 0 0 1-2 2H3a2 2 0 0 1-2-2h1a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V4a1 1 0 0 0-1-1H3a1 1 0 0 0-1 1H1a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v9a1 1 0 0 0 1-1V2a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1H3a2 2 0 0 1 2-2"/>
                            <path d="M1 6v-.5a.5.5 0 0 1 1 0V6h.5a.5.5 0 0 1 0 1h-2a.5.5 0 0 1 0-1zm0 3v-.5a.5.5 0 0 1 1 0V9h.5a.5.5 0 0 1 0 1h-2a.5.5 0 0 1 0-1zm0 2.5v.5H.5a.5.5 0 0 0 0 1h2a.5.5 0 0 0 0-1H2v-.5a.5.5 0 0 0-1 0"/>
                        </svg>
                        ${titles.replaceAll("-", " ")}
                        <span onclick="toggleRowMenu(event, '${titles}', null)" class="row-action-btn float-end text-secondary ms-1" title="More actions">
                            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" class="bi bi-three-dots-vertical" viewBox="0 0 16 16">
                            <path d="M9.5 13a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0m0-5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0m0-5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0"/></svg>
                        </span>
                    </button>
                    <div class=" ${activeNote == titles ? 'active-note-div' : 'hide'} page-list-div border-l-b" id="${titles}">${pagelist}</div>
                </div>`;
    })
    $("#indexListing").html(html);
    updateHomeScreen();
}

/* Home screen vs. editor: the feature overview is shown whenever no file is
   open, so the empty title/textarea is never seen on the home screen */
function updateHomeScreen() {
    const home = !activePage;
    $('#homeScreen').css('display', home ? 'flex' : 'none');
    $('#editorInputs').css('display', home ? 'none' : 'flex');

    const hint = document.getElementById('homeHint');
    if (hint) {
        const phone = window.matchMedia('(max-width: 767.98px)').matches;

        hint.textContent = phone
            ? 'Tap ☰ to see your notebooks,\nor start a new notebook.'
            : 'Select a note to open it,\nor start a new notebook.';
    }

    renderRecents();
}

/* ---------------------- recent files (home screen) ----------------------
   The 5 files opened or saved most recently, newest first. Stored locally
   as [{n: noteKey, p: pageName, t: savedAt}]; entries whose note/file no
   longer exists are dropped when the list is rendered. */
const RECENT_FILES_KEY = 'recent_files';
const RECENT_FILES_MAX = 5;

async function getRecents() {
    try {
        const raw = await stGet(RECENT_FILES_KEY);
        const list = JSON.parse(raw || '[]');
        return Array.isArray(list) ? list : [];
    } catch (e) {
        return [];
    }
}

async function recordRecent(noteKey, pageName) {
    if (!noteKey || !pageName) return;
    const list = (await getRecents()).filter(function(r) {
        if (!r || !notes[r.n] || notes[r.n].indexOf(r.p) < 0) return false; // drop deleted files
        return !(r.n === noteKey && r.p === pageName);
    });
    list.unshift({ n: noteKey, p: pageName, t: Date.now() });
    await stSet(RECENT_FILES_KEY, JSON.stringify(list.slice(0, RECENT_FILES_MAX))); // storage full/blocked — recents are optional
}

/* Document glyph for the recent rows (same icon the sidebar uses) */
const FILE_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15" fill="currentColor" class="bi bi-file-earmark-text" viewBox="0 0 16 16">'
    + '<path d="M5.5 7a.5.5 0 0 0 0 1h5a.5.5 0 0 0 0-1zM5 9.5a.5.5 0 0 1 .5-.5h5a.5.5 0 0 1 0 1h-5a.5.5 0 0 1-.5-.5m0 2a.5.5 0 0 1 .5-.5h2a.5.5 0 0 1 0 1h-2a.5.5 0 0 1-.5-.5"/>'
    + '<path d="M9.5 0H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V4.5zm0 1v2A1.5 1.5 0 0 0 11 4.5h2V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1z"/>'
    + '</svg>';

/* "just now" / "6h ago" / "2d ago" / "12 Sep" label on the right of a row */
function relTime(ts) {
    if (!ts) return '';
    const secs = Math.floor((Date.now() - ts) / 1000);
    if (secs < 60) return 'just now';
    if (secs < 3600) return Math.floor(secs / 60) + 'm ago';
    if (secs < 86400) return Math.floor(secs / 3600) + 'h ago';
    const days = Math.floor(secs / 86400);
    if (days < 7) return days + 'd ago';
    return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

async function renderRecents() {
    const wrap = document.getElementById('recentWrap');
    const box = document.getElementById('recentFiles');
    if (!wrap || !box) return;

    const phone = window.matchMedia('(max-width: 767.98px)').matches;
    const items = (await getRecents()).filter(function(r) {
        return r && notes[r.n] && notes[r.n].indexOf(r.p) >= 0;
    }).slice(0, RECENT_FILES_MAX);

    box.innerHTML = '';
    items.forEach(function(r) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'recent-row';
        row.title = 'Open "' + r.p.replaceAll('-', ' ') + '"';

        const icon = document.createElement('span');
        icon.className = 'rr-icon';
        icon.innerHTML = FILE_ICON_SVG; // fixed markup, contains no user data

        const body = document.createElement('span');
        body.className = 'rr-body';
        const file = document.createElement('span');
        file.className = 'rr-name';
        file.textContent = r.p.replaceAll('-', ' ');
        const note = document.createElement('span');
        note.className = 'rr-note';
        note.textContent = 'in ' + r.n.replaceAll('-', ' ');
        body.appendChild(file);
        body.appendChild(note);

        const time = document.createElement('span');
        time.className = 'rr-time';
        time.textContent = relTime(r.t);

        row.appendChild(icon);
        row.appendChild(body);
        row.appendChild(time);
        row.addEventListener('click', function() { openRecent(r.n, r.p); });
        box.appendChild(row);
    });

    // Keep the section when it has rows, or on phones (it holds the "New notebook" row)
    wrap.style.display = (items.length || phone) ? '' : 'none';
}

/* Open a file from the home-screen recent list: select its note first so the
   sidebar state (highlights, page list) stays consistent, then open the file */
function openRecent(noteKey, pageName) {
    if (!notes[noteKey]) {
        showToast('That notebook no longer exists.', 'danger');
        return;
    }
    const idx = notes[noteKey].indexOf(pageName);
    if (idx < 0) {
        showToast('That note no longer exists.', 'danger');
        return;
    }
    selectNotee(noteKey);
    selectFile(noteKey, idx);
}

/* Home screen: deselect the note and the file, collapse the page lists and
   clear the editor. Bound to the "My-NoTeBoOk" headings (top bar + sidebar) */
function goHome() {
    activeNote = '';
    activePage = '';
    $('#fileTitle').val('').prop('disabled', true);
    editorClear();
    editorEnable(false);
    $('#saveNote').text('');
    showIndex();
}

function selectNotee(ttl) {
    $('.select-note-btn').removeClass('active-note-btn');
    $('.page-list-div').removeClass('active-note-div').hide();
    $(`#${ttl}-btn`).addClass('active-note-btn');
    $(`#${ttl}`).addClass('active-note-div');
    activeNote = ttl;
    activePage = '';
    $('#fileTitle').val('').prop('disabled', true); // no file open → nothing to rename
    editorClear();
    editorEnable(false);
    $("#saveNote").text('');
    $(`#${ttl}`).show();
    updateHomeScreen(); // no file open yet → show the feature overview
}

function showNewFileInput(ttl) {
    $(`#newFileTitle-${ttl}, #newFileAdd-${ttl}`).show();
}

function createFile(ttl) {
    let newFileInput = $(`#newFileTitle-${ttl}`);
    if (newFileInput.val() != '') {
        let fileName = (newFileInput.val()).replaceAll(" ", "-");
        if (notes[ttl].includes(fileName)) {
            showToast('Note with this name already exist.', 'danger');
        }else{
            notes[ttl].unshift(fileName); // new file appears on top of the list
            updateIndex('file');
            showIndex();
        }
    }
    $(`#newFileTitle-${ttl}, #newFileAdd-${ttl}`).hide();
}

async function selectFile(ttl, pgs) {
    activePage = notes[ttl][pgs];
    activeNote = ttl;
    $('#fileTitle').val(activePage); // editable: renames this file on blur/Enter
    editorClear();
    editorEnable(true);
    $('.select-file').removeClass('active-file');
    $(`#${ttl}-${pgs}`).addClass('active-file');
    let file = await getFileFromStorage(ttl, activePage);
    viewPage(file);
    await recordRecent(ttl, activePage); // keeps the home-screen "Recent files" list fresh
    updateHomeScreen(); // file open → hide the feature overview
    closeSidebarOnMobile();
}

$(`#saveNote`).on('click', async function() {
    let text = editorHTML();
    let title = $('#fileTitle').val();

    if (!editorEmpty() && $("#saveNote").text() == 'Save') {
        let file = {'note_name': activeNote, 'page_name': activePage, 'text_note': text};
        const ok = await saveFileToStorage(activeNote, activePage, text);
        if (ok) {
            await recordRecent(activeNote, activePage); // a save counts as a recent hit too
            let msg = 'Note saved successfully.';
            showToast(msg, 'success');
            viewPage(file);
        }else{
            showToast('Something went wrong.', 'danger');
        }
    }else if ($("#saveNote").text() == 'Edit') {
        editorEnable(true);
        $("#saveNote").text('Save');
        if (quill) quill.focus(); // keep typing where the user left off
    }
});

// "PDF" next to Save: print-to-PDF the file currently open in the editor
$('#printPdfBtn').on('click', function() {
    if (activeNote && activePage) downloadFileAsPDF(activeNote, activePage);
});

function viewPage(pageData) {
    if (Object.keys(pageData).length === 0) {
        editorClear();
        editorEnable(true);
        $("#saveNote").text('Save');
    }else{
        editorLoad(pageData.text_note);
        $("#saveNote").text('Edit');
        editorEnable(false);
    }
}

/* ---------------------- Download as PDF ----------------------
   html2pdf.js (bundled locally — jsPDF + html2canvas): fill the off-screen
   #printView with this file's content (styled through Quill's .ql-editor
   classes, so headings, colors, lists and math match the editor), then
   html2pdf slices it into A4 pages and saves <file>.pdf directly — no print
   dialog, works fully offline (PWA). The output is image-based, so the
   text in the PDF is not selectable. */
var pdfExportBusy = false;

async function downloadFileAsPDF(ttl, pgs) {
    if (pdfExportBusy) return; // no double exports while one is running
    if (!ttl || pgs === null || pgs === undefined || pgs === '') return;
    const stage = document.getElementById('printView');
    const titleEl = document.getElementById('printTitle');
    const bodyEl = document.getElementById('printBody');
    if (!stage || !titleEl || !bodyEl) return;
    if (typeof html2pdf !== 'function') {
        showToast('PDF export is not available.', 'danger');
        return;
    }
    pdfExportBusy = true; // covers the async storage read below too

    let content;
    if (ttl === activeNote && pgs === activePage && quill) {
        content = editorHTML(); // the file on screen, unsaved edits included
    } else {
        const file = await getFileFromStorage(ttl, pgs);
        content = (file && file.text_note != null) ? String(file.text_note) : '';
    }

    titleEl.textContent = String(pgs).replaceAll('-', ' ');
    if (NOTE_HTML_RE.test(content)) {
        bodyEl.innerHTML = content;
    } else {
        // plain-text file (saved before rich editing): one paragraph per
        // line, the same way Quill's setText() shows it in the editor
        const esc = content
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
        bodyEl.innerHTML = '<p>' + esc.split('\n').join('</p><p>') + '</p>';
    }

    pdfExportBusy = true;
    const btn = document.getElementById('printPdfBtn');
    if (btn) btn.disabled = true;

    function finish(err) {
        pdfExportBusy = false;
        if (btn) btn.disabled = false;
        if (err) {
            console.error('PDF export failed', err);
            showToast('Something went wrong.', 'danger');
        } else {
            showToast('PDF saved.', 'success');
        }
    }

    /* html2pdf rounds its layout grid DOWN to whole pixels (1046px per
       page) but slices the rendered canvas with the exact A4 ratio
       (1046.7px per page). The pagebreak plugin pushes lines that would
       straddle the grid onto the next multiple of it — yet the slice line
       drifts ~0.7px further below that grid with every page, and after a
       few pages it shaves the tops off exactly those pushed lines. Fix:
       anchor the grid on the exact rows the canvas will be sliced at, so
       every cut lands precisely on a block boundary and no line is ever
       cut between two pages. */
    const PDF_SCALE = 2;

    function runExport(sliceGrid) {
        let grid = sliceGrid || 0;
        let contW = 0;
        html2pdf().set({
            margin: 10,
            filename: titleEl.textContent + '.pdf',
            image: { type: 'jpeg', quality: 0.98 },
            html2canvas: { scale: PDF_SCALE, backgroundColor: '#ffffff', useCORS: true, logging: false },
            jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
            pagebreak: { mode: ['css', 'legacy'] }
        }).from(stage).then(function() {
            const ps = this.prop.pageSize;
            if (!ps || !ps.inner) return;
            // container width in CSS px (html2pdf's own toPx, unfloored)
            contW = ps.inner.width * ps.k / 72 * 96;
            if (!grid) {
                // html2canvas sizes its canvas from ceil'd bounds; from
                // there the slice rows follow deterministically
                const cvW = Math.floor(Math.ceil(contW) * PDF_SCALE);
                grid = Math.floor(cvW * ps.inner.ratio) * contW / cvW;
            }
            ps.inner.px.height = grid; // pagebreak plugin reads this
        }).toCanvas().then(function() {
            if (sliceGrid) return; // already re-run with measured spacing
            // safety net: if the prediction missed, restart once with the
            // spacing measured from the real canvas
            const cv = this.prop.canvas;
            const measured = Math.floor(cv.width * this.prop.pageSize.inner.ratio) * contW / cv.width;
            if (Math.abs(measured - grid) > 0.05) {
                const err = new Error('page grid mismatch');
                err.measured = measured;
                throw err;
            }
        }).save().then(function() {
            finish();
        }).catch(function(err) {
            if (err && err.measured && !sliceGrid) return runExport(err.measured);
            finish(err);
        });
    }
    runExport(0);
}

/* ---------------------- delete functionality ---------------------- */

function deleteNote(event, ttl) {
    if (event) event.stopPropagation();
    showConfirmToast(`Delete notebook "${ttl.replaceAll("-", " ")}" and all its notes? This cannot be undone.`, async function(confirmed) {
        // User confirmed - proceed with deletion
        if (!confirmed) return;
        for (const pageName of (notes[ttl] || [])) {
            await deleteFileFromStorage(ttl, pageName);
        }

        delete notes[ttl];
        const ok = await saveNotesToStorage();

        if (ok) {
            if (activeNote === ttl) {
                activeNote = '';
                activePage = '';
                $('#fileTitle').val('').prop('disabled', true);
                editorClear();
                editorEnable(false);
                $("#saveNote").text('');
            }
            showToast('Notebook deleted.', 'success');
            showIndex();
        } else {
            showToast('Something went wrong.', 'danger');
        }
    });
}

function deleteFile(event, ttl, pgs) {
    if (event) event.stopPropagation();
    const pageName = notes[ttl][pgs];
    showConfirmToast(
        `Delete note "${pageName.replaceAll("-", " ")}"? This cannot be undone.`,
        async function(confirmed) {
            // User confirmed - proceed with deletion
            if (!confirmed) return;
            await deleteFileFromStorage(ttl, pageName);
            notes[ttl].splice(pgs, 1);
            const ok = await saveNotesToStorage();

            if (ok) {
                if (activeNote === ttl && activePage === pageName) {
                    activePage = '';
                    $('#fileTitle').val('').prop('disabled', true);
                    editorClear();
                    editorEnable(false);
                    $("#saveNote").text('');
                }
                showToast('Note deleted.', 'success');
                showIndex();
                if (activeNote === ttl) {
                    selectNotee(ttl);
                }
            } else {
                showToast('Something went wrong.', 'danger');
            }
        }
    );
}

/* ---------------------- popup backdrop ---------------------- */
/* While a centered popup (delete confirm / rename) is open, a blurred
   backdrop (#popupBackdrop) covers the app: clicks land on it instead of the
   background, and the background shell goes inert so keyboard focus can't
   reach into it either. Wired to each popup's Bootstrap toast events below. */
function setPopupBackdrop(show) {
    const bd = document.getElementById('popupBackdrop');
    if (bd) bd.classList.toggle('show', !!show);
    document.querySelectorAll('.app-wrap > .row, .mobile-topbar').forEach(function(el) {
        if (show) el.setAttribute('inert', '');
        else el.removeAttribute('inert');
    });
}

// show.bs.toast → backdrop up immediately (before the popup finishes its
// fade-in); hidden.bs.toast → take it down, but only once the OTHER popup
// has hidden too (the two popups never really overlap, but stay safe).
['confirmToast', 'renameToast'].forEach(function(id) {
    const el = document.getElementById(id);
    if (!el) return;
    const otherId = (id === 'confirmToast') ? 'renameToast' : 'confirmToast';
    el.addEventListener('show.bs.toast', function() { setPopupBackdrop(true); });
    el.addEventListener('hidden.bs.toast', function() {
        const other = document.getElementById(otherId);
        if (!other || !other.classList.contains('show')) setPopupBackdrop(false);
    });
});

/**
 * Show a toast-based confirmation dialog.
 * The toast stays open until the user clicks a button.
 * @param {string} message - The confirmation message
 * @param {Function} onConfirmed - Called with true when "Take action" clicked, false when "Close" clicked
 */
function showConfirmToast(message, onConfirmed) {
    const toastEl = document.getElementById('confirmToast');
    const toastBody = document.getElementById('confirmToastBody');
    const toastTakeAction = document.getElementById('toastTakeAction');
    const toastCloseBtn = document.getElementById('toastCloseBtn');

    if (!toastEl || !toastBody) {
        // Fallback: element missing (e.g. stale cached page) — fall back to browser confirm
        onConfirmed(confirm(message));
        return;
    }

    toastBody.innerText = message;

    // Reuse the existing Bootstrap Toast instance if one exists on this element
    let bsToast = bootstrap.Toast.getInstance ? bootstrap.Toast.getInstance(toastEl) : null;
    if (!bsToast) {
        bsToast = new bootstrap.Toast(toastEl, { autohide: true, delay: 8000 });
    }

    // "Take action" — confirm and close
    toastTakeAction.onclick = function() {
        bsToast.hide();
        onConfirmed(true);
    };

    // "Close" — cancel and close
    if (toastCloseBtn) {
        toastCloseBtn.onclick = function() {
            bsToast.hide();
            onConfirmed(false);
        };
    }

    bsToast.show();
}

/* ---------------------- rename functionality ---------------------- */

/* Names are stored dash-separated ("My-Note"), exactly like the "new notebook" /
   "new note" inputs create them: letters, digits and spaces only, collapsed,
   then spaces become dashes. */
function normalizeNameInput(raw) {
    return String(raw == null ? '' : raw)
        .replace(/[^a-zA-Z0-9 ]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .replaceAll(' ', '-');
}

/* One "⋯" action button per row opens a small Rename / Delete menu. The menu
   is appended to <body> (a <button> row cannot contain interactive children)
   and is position:fixed, so it stays put while the sidebar scrolls. */
var rowMenuEl = null;

function closeRowMenu() {
    if (!rowMenuEl) return;
    rowMenuEl.remove();
    rowMenuEl = null;
    document.removeEventListener('click', rowMenuOutsideClick, true);
    const list = document.getElementById('indexListing');
    if (list) list.removeEventListener('scroll', closeRowMenu, true);
}

function rowMenuOutsideClick(e) {
    // clicks inside the menu are handled by the menu itself; clicks on any ⋯
    // icon are handled by toggleRowMenu (it closes the old menu itself, and
    // must see the click to tell "same row → close" from "other row → swap")
    if (rowMenuEl && rowMenuEl.contains(e.target)) return;
    if (e.target.closest && e.target.closest('.row-action-btn')) return;
    closeRowMenu();
}

function toggleRowMenu(event, ttl, pgs) {
    event.stopPropagation(); // don't also select the note / open the file
    const isNote = (pgs === null || pgs === undefined || pgs === '');
    const rowKey = ttl + '|' + (isNote ? '' : pgs);
    const sameRow = !!(rowMenuEl && rowMenuEl.dataset.rowKey === rowKey);
    closeRowMenu();
    if (sameRow) return; // second tap on the same ⋯ just closes the menu

    const menu = document.createElement('div');
    menu.className = 'row-action-menu';
    menu.dataset.rowKey = rowKey;
    menu.innerHTML = `<button type="button" class="row-action-item ra-rename">
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" class="bi bi-pen" viewBox="0 0 16 16">
            <path d="m13.498.795.149-.149a1.207 1.207 0 1 1 1.707 1.708l-.149.148a1.5 1.5 0 0 1-.059 2.059L4.854 14.854a.5.5 0 0 1-.233.131l-4 1a.5.5 0 0 1-.606-.606l1-4a.5.5 0 0 1 .131-.232l9.642-9.642a.5.5 0 0 0-.642.056L6.854 4.854a.5.5 0 1 1-.708-.708L9.44.854A1.5 1.5 0 0 1 11.5.796a1.5 1.5 0 0 1 1.998-.001m-.644.766a.5.5 0 0 0-.707 0L1.95 11.756l-.764 3.057 3.057-.764L14.44 3.854a.5.5 0 0 0 0-.708z"/>
            </svg> Rename
          </button>`
        + (isNote ? '' : `<button type="button" class="row-action-item ra-pdf">
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" class="bi bi-download" viewBox="0 0 16 16">
            <path d="M.5 9.9a.5.5 0 0 1 .5.5v2.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2.5a.5.5 0 0 1 1 0v2.5a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2v-2.5a.5.5 0 0 1 .5-.5z"/>
            <path d="M7.646 11.854a.5.5 0 0 0 .708 0l3-3a.5.5 0 0 0-.708-.708L8.5 10.293V1.5a.5.5 0 0 0-1 0v8.793L5.354 8.146a.5.5 0 1 0-.708.708l3 3z"/>
            </svg> Download PDF
          </button>`)
        + `<button type="button" class="row-action-item ra-delete text-danger">
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" class="bi bi-trash-fill" viewBox="0 0 16 16">
            <path d="M2.5 1a1 1 0 0 0-1 1v1a1 1 0 0 0 1 1H3v9a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2V4h.5a1 1 0 0 0 1-1V2a1 1 0 0 0-1-1H10a1 1 0 0 0-1-1H7a1 1 0 0 0-1 1zm3 4a.5.5 0 0 1 .5.5v7a.5.5 0 0 1-1 0v-7a.5.5 0 0 1 .5-.5M8 5a.5.5 0 0 1 .5.5v7a.5.5 0 0 1-1 0v-7A.5.5 0 0 1 8 5m3 .5v7a.5.5 0 0 1-1 0v-7a.5.5 0 0 1 1 0"/>
            </svg> Delete
           </button>`;
    menu.querySelector('.ra-rename').addEventListener('click', function(e) {
        e.stopPropagation();
        closeRowMenu();
        openRowRename(ttl, pgs);
    });
    const pdfBtn = menu.querySelector('.ra-pdf');
    if (pdfBtn) { // files only — a note row has no content of its own
        pdfBtn.addEventListener('click', function(e) {
            e.stopPropagation();
            closeRowMenu();
            // pgs here is the array index (same as delete/rename above)
            downloadFileAsPDF(ttl, (notes[ttl] || [])[pgs]);
        });
    }
    menu.querySelector('.ra-delete').addEventListener('click', function(e) {
        e.stopPropagation();
        closeRowMenu();
        if (isNote) deleteNote(null, ttl);
        else deleteFile(null, ttl, pgs);
    });
    document.body.appendChild(menu);

    // right under the ⋯ icon, right-aligned, kept inside the viewport
    const icon = event.currentTarget;
    const r = icon.getBoundingClientRect();
    let top = r.bottom + 4;
    let left = r.right - menu.offsetWidth;
    if (top + menu.offsetHeight > window.innerHeight - 4) top = Math.max(4, r.top - menu.offsetHeight - 4);
    if (left < 4) left = 4;
    menu.style.top = top + 'px';
    menu.style.left = left + 'px';

    rowMenuEl = menu;
    // the click that opened this menu has already passed the capture phase,
    // so this listener only ever sees the NEXT click
    document.addEventListener('click', rowMenuOutsideClick, true);
    const list = document.getElementById('indexListing');
    if (list) list.addEventListener('scroll', closeRowMenu, true);
}

/* "Rename" in the row menu → the centered rename popup */
function openRowRename(ttl, pgs) {
    const isNote = (pgs === null || pgs === undefined || pgs === '');
    const current = isNote ? ttl : (notes[ttl] && notes[ttl][pgs]);
    if (current == null) return;
    showRenameToast(
        'Rename ' + (isNote ? 'notebook' : 'note') + ' "' + current.replaceAll('-', ' ') + '"',
        current,
        isNote ? 30 : 60,
        function(raw) { return isNote ? renameNoteTo(ttl, raw) : renameFileTo(ttl, current, raw); }
    );
}

/* Rename popup — the same centered toast as the delete confirmation, plus a
   text field and a Save button. onSave returns false to keep the popup open
   (a danger toast has already said why the name was rejected). Never
   auto-hides: typing must not close it; Save / Cancel / Esc do. */
function showRenameToast(message, currentName, maxLength, onSave) {
    const toastEl = document.getElementById('renameToast');
    const toastBody = document.getElementById('renameToastBody');
    const input = document.getElementById('renameToastInput');
    const saveBtn = document.getElementById('renameToastSave');
    const cancelBtn = document.getElementById('renameToastCancel');

    if (!toastEl || !input || typeof bootstrap === 'undefined') {
        // Stale cached page without the popup — fall back to a browser prompt
        const v = prompt(message, currentName == null ? '' : String(currentName).replaceAll('-', ' '));
        if (v !== null) Promise.resolve(onSave(v)).catch(function() { /* a toast said why */ });
        return;
    }

    toastBody.innerText = message;
    input.maxLength = maxLength;
    input.value = String(currentName == null ? '' : currentName).replaceAll('-', ' ');

    let bsToast = bootstrap.Toast.getInstance ? bootstrap.Toast.getInstance(toastEl) : null;
    if (!bsToast) bsToast = new bootstrap.Toast(toastEl, { autohide: false });
    bsToast.show();

    let saving = false; // no double-submit while an async rename is in flight
    function save() {
        if (saving) return;
        saving = true;
        // onSave may be sync or async (storage writes are async) — handle both
        Promise.resolve(onSave(input.value)).then(function(ok) {
            saving = false;
            if (ok) {
                bsToast.hide();
            } else {
                input.focus(); // rejected — a toast said why; let the user fix it
                input.select();
            }
        }).catch(function(e) {
            saving = false;
            console.error('Rename failed', e);
            input.focus();
            input.select();
        });
    }
    saveBtn.onclick = save;
    cancelBtn.onclick = function() { bsToast.hide(); };
    input.onkeydown = function(e) {
        if (e.key === 'Enter') {
            e.preventDefault();
            save();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            bsToast.hide();
        }
    };

    // focus the field (it starts hidden with the toast); re-focus when the
    // toast has finished showing, and never stack stale shown-listeners
    input.focus();
    input.select();
    if (toastEl._renameShown) toastEl.removeEventListener('shown.bs.toast', toastEl._renameShown);
    toastEl._renameShown = function() {
        toastEl.removeEventListener('shown.bs.toast', toastEl._renameShown);
        input.focus();
        input.select();
    };
    toastEl.addEventListener('shown.bs.toast', toastEl._renameShown);
}

/* Rename a note: rebuild the index in place (sidebar order is kept), move
   every file's storage key to the new note name and rewrite the note_name
   inside each payload, so no file content is ever lost. Returns true when
   nothing more to do (or the rename succeeded) so the popup closes. */
async function renameNoteTo(oldTtl, raw) {
    const newTtl = normalizeNameInput(raw);
    if (!newTtl) {
        showToast('Notebook title cannot be empty.', 'danger');
        return false;
    }
    if (newTtl === oldTtl) return true; // unchanged — just close the editor
    if (Object.prototype.hasOwnProperty.call(notes, newTtl)) {
        showToast('Notebook title already exist.', 'danger');
        return false;
    }

    const prevNotes = notes;
    const pages = notes[oldTtl] || [];
    const oldKeys = pages.map(function(p) { return fileKey(oldTtl, p); });
    const newKeys = pages.map(function(p) { return fileKey(newTtl, p); });

    // 1. rebuild the index, renaming the key where it sits (order preserved)
    const rebuilt = {};
    Object.keys(notes).forEach(function(k) { rebuilt[k === oldTtl ? newTtl : k] = notes[k]; });

    // 2. move each file's payload to the new key (note_name rewritten inside).
    //    One transaction for every move: a partial rename can never be observed.
    const moves = []; // {oldKey, newKey, raw} for rollback
    const sets = {};
    let failed = false;
    for (let i = 0; i < pages.length; i++) {
        const oldKey = oldKeys[i];
        const newKey = newKeys[i];
        let rawFile = null;
        try { rawFile = await stGet(oldKey); } catch (e) { failed = true; break; }
        if (rawFile === null) continue; // never saved — nothing to move
        try {
            const data = JSON.parse(rawFile);
            data.note_name = newTtl;
            sets[newKey] = JSON.stringify(data);
            moves.push({ oldKey: oldKey, newKey: newKey, raw: rawFile });
        } catch (e) {
            console.error('Failed to move file data on note rename', e);
            failed = true;
            break;
        }
    }
    if (!failed && moves.length) {
        failed = !(await stBatch(sets, moves.map(function(m) { return m.oldKey; })));
    }
    async function rollbackMoves() {
        const backSets = {};
        const backRemoves = [];
        moves.forEach(function(m) { backSets[m.oldKey] = m.raw; backRemoves.push(m.newKey); });
        if (moves.length) await stBatch(backSets, backRemoves);
    }
    if (failed) {
        await rollbackMoves();
        showToast('Something went wrong.', 'danger');
        return false;
    }

    // 3. stamp the sync BEFORE saving the index (saving triggers scheduleSync):
    //    the Drive merge reads a rename as "old keys deleted + new keys created"
    if (typeof gsMarkChange === 'function') {
        oldKeys.concat(newKeys).forEach(function(k) { gsMarkChange(k); });
    }

    // 4. persist the index; undo the file moves if that fails
    notes = rebuilt;
    if (!(await saveNotesToStorage())) {
        notes = prevNotes;
        await rollbackMoves();
        showToast('Something went wrong.', 'danger');
        return false;
    }

    // 5. keep the open state and the home-screen recents consistent
    if (activeNote === oldTtl) activeNote = newTtl;
    await renameRecents(oldTtl, null, newTtl, null);
    showToast('Notebook renamed.', 'success');
    showIndex();
    return true;
}

/* Rename one file: move its storage key (content preserved, page_name
   rewritten inside the payload), update the index entry and, when it is the
   open file, activePage + the title bar. */
async function renameFileTo(ttl, oldPage, raw) {
    const newPage = normalizeNameInput(raw);
    if (!newPage) {
        showToast('Note name cannot be empty.', 'danger');
        return false;
    }
    if (newPage === oldPage) return true; // unchanged — just close the editor
    if (!notes[ttl]) {
        showToast('Something went wrong.', 'danger');
        return false;
    }
    if (notes[ttl].includes(newPage)) {
        showToast('Note with this name already exist.', 'danger');
        return false;
    }
    const idx = notes[ttl].indexOf(oldPage);
    if (idx < 0) {
        showToast('Something went wrong.', 'danger');
        return false;
    }

    const oldKey = fileKey(ttl, oldPage);
    const newKey = fileKey(ttl, newPage);

    // 1. move the payload so the content follows the new name (one transaction)
    let rawFile = null;
    try { rawFile = await stGet(oldKey); } catch (e) { rawFile = null; }
    if (rawFile !== null) {
        let moved = false;
        try {
            const data = JSON.parse(rawFile);
            data.page_name = newPage;
            moved = await stBatch({ [newKey]: JSON.stringify(data) }, [oldKey]);
        } catch (e) {
            console.error('Failed to move file data on rename', e);
        }
        if (!moved) {
            showToast('Something went wrong.', 'danger');
            return false;
        }
    }

    // 2. update the index (rollback both sides if persisting fails)
    notes[ttl][idx] = newPage;
    if (!(await saveNotesToStorage())) {
        notes[ttl][idx] = oldPage;
        if (rawFile !== null) {
            await stBatch({ [oldKey]: rawFile }, [newKey]);
        }
        showToast('Something went wrong.', 'danger');
        return false;
    }

    // 3. Drive merge sees the rename as delete-old + create-new
    if (typeof gsMarkChange === 'function') {
        gsMarkChange(oldKey);
        gsMarkChange(newKey);
    }

    // 4. the open file keeps working under its new name
    if (activeNote === ttl && activePage === oldPage) {
        activePage = newPage;
        $('#fileTitle').val(newPage);
    }
    await renameRecents(ttl, oldPage, ttl, newPage);
    showToast('Note renamed.', 'success');
    showIndex();
    return true;
}

/* Point the home-screen "Recent files" rows at the new names (local-only
   list — google-sync does not upload it) */
async function renameRecents(oldNote, oldPage, newNote, newPage) {
    let list;
    try {
        const raw = await stGet(RECENT_FILES_KEY);
        list = JSON.parse(raw || '[]');
    } catch (e) { return; }
    if (!Array.isArray(list)) return;
    let changed = false;
    list.forEach(function(r) {
        if (!r) return;
        if (oldNote && r.n === oldNote && r.n !== newNote) { r.n = newNote; changed = true; }
        if (oldPage && r.p === oldPage && r.p !== newPage && r.n === newNote) { r.p = newPage; changed = true; }
    });
    if (!changed) return;
    await stSet(RECENT_FILES_KEY, JSON.stringify(list));
}

/* The title bar doubles as the rename field for the open file:
   Enter commits, Esc reverts, blur (clicking anywhere else) commits too */
$('#fileTitle').on('keydown', function(e) {
    if (e.key === 'Enter') {
        e.preventDefault();
        this.blur(); // commit through the blur handler below
    } else if (e.key === 'Escape') {
        e.preventDefault();
        $(this).val(activePage); // cancel — show the stored name again
        this.blur(); // …which now sees no change and does nothing
    }
});
$('#fileTitle').on('blur', async function() {
    if (!activeNote || !activePage) return; // no file open
    const val = $(this).val();
    if (val === activePage) return; // untouched
    const ok = await renameFileTo(activeNote, activePage, val);
    if (!ok) {
        $(this).val(activePage); // rejected (a toast said why) — show the real name
    }
});

/* ---------------------- mobile sidebar drawer ---------------------- */

function openSidebar() {
    $('#sideNevCol').addClass('open');
    $('#sidebarOverlay').addClass('show');
}

function toggleSidebar() {
    $('#sideNevCol').toggleClass('open');
    $('#sidebarOverlay').toggleClass('show');
}

function closeSidebar() {
    $('#sideNevCol').removeClass('open');
    $('#sidebarOverlay').removeClass('show');
}

function closeSidebarOnMobile() {
    if (window.matchMedia('(max-width: 767.98px)').matches) {
        closeSidebar();
    }
}