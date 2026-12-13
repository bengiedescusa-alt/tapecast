// The watch page: player, captions, transcript, chapters, comments, reactions
// and documents for everyone who may watch; renaming, editing, deleting and
// insights for the person who recorded it. The player's files, the password and
// sign-in prompts, sharing, the thumbnail, comments, reactions, the strip,
// insights, documents, cutting sections out and correcting the transcript live
// in their own files.
import { showActivityLink } from './activity.js';
import { $, api, clock, count, day, el, parseClock, parseStart, setState, workspaceName } from './common.js';
import { setUpComments } from './comments.js';
import { setUpCta } from './cta.js';
import { fineClock, setUpCuts } from './cuts.js';
import { setUpDocuments } from './documents.js';
import { setUpFixes } from './fixes.js';
import { fetchWatch, showGate } from './gate.js';
import { LANGUAGES, languageName } from './languages.js';
import { setUpInsights } from './insights.js';
import { setUpPlayer } from './player.js';
import { setUpReactions } from './reactions.js';
import { setUpShare } from './share.js';
import { setUpStrip } from './strip.js';
import { followTalk } from './talk.js';
import { setUpThumbnail } from './thumbnail.js';
import { trackViewing } from './tracker.js';

const id = location.pathname.split('/')[2];
const video = $('video');
const SPEEDS = [0.8, 1, 1.2, 1.5, 1.7, 2, 2.5];
const TABS = ['transcript', 'chapters', 'comments', 'documents', 'insights'];
const params = new URLSearchParams(location.search);

let view = null;
let viewToken = null;
let tab = null;
let tabPicked = false; // until someone picks a tab, the first one with something in it shows
let lines = []; // { start, node } for whichever list is showing
let pollTimer = null;
let renaming = false;
let sideKey = '';
let signedIn = false;

// ------------------------------------------------------------------ player ---

for (const speed of SPEEDS) $('speed').append(el('option', { value: String(speed), text: `${speed}×` }));
$('speed').value = localStorage.getItem('tapecast-speed') || '1';
$('speed').addEventListener('change', () => {
  video.playbackRate = Number($('speed').value);
  localStorage.setItem('tapecast-speed', $('speed').value);
});

// A link can open the video at a moment: ?t=83 or ?t=1m23s.
const player = setUpPlayer(video, { startAt: parseStart(params.get('t')), rate: () => Number($('speed').value), renew: () => refresh() });

function seek(seconds) {
  video.currentTime = seconds;
  video.play().catch(() => {});
}

video.addEventListener('timeupdate', () => {
  let current = null;
  for (const line of lines) {
    if (line.start <= video.currentTime + 0.05) current = line;
    else break;
  }
  for (const line of lines) line.node.classList.toggle('now', line === current);
  if (current && !$('panel').hidden && !$('panel').matches(':hover') && !$('find').value) keepInView($('panel'), current.node);
});

/** Scrolls a list, and only the list, so that one of its rows shows. */
function keepInView(box, node) {
  const top = node.offsetTop - box.offsetTop;
  if (top < box.scrollTop) box.scrollTop = top;
  else if (top + node.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = top + node.offsetHeight - box.clientHeight;
}

// ---------------------------------------------------------------- side list ---

function highlighted(text, needle) {
  if (!needle) return [text];
  const out = [];
  const lower = text.toLowerCase();
  let from = 0;
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at < 0) break;
    if (at > from) out.push(text.slice(from, at));
    out.push(el('mark', { text: text.slice(at, at + needle.length) }));
    from = at + needle.length;
  }
  out.push(text.slice(from));
  return out;
}

function renderLines() {
  const needle = tab === 'transcript' ? $('find').value.trim().toLowerCase() : '';
  const fixing = tab === 'transcript' && fixes.on();
  // Rebuilding the list resets its scroll position, so only do it when something changed.
  // The captions' address changes with every change to the cut or to the wording.
  const key = [tab, needle, fixing, view.version, view.captions, view.cues.length, view.chapters.length, view.cues.at(-1)?.text].join('|');
  if (key === sideKey) return;
  sideKey = key;
  const items = tab === 'chapters' ? view.chapters.map((chapter) => ({ start: chapter.start, text: chapter.title })) : view.cues;
  lines = [];
  const nodes = [];
  for (const [index, item] of items.entries()) {
    if (needle && !item.text.toLowerCase().includes(needle)) continue;
    const node = fixing
      ? fixes.row(item, index, highlighted(item.text, needle))
      : el(
          'button',
          { type: 'button', class: `line${tab === 'chapters' ? ' chapter' : ''}`, onclick: () => seek(item.start) },
          el('time', { text: clock(item.start) }),
          el('span', {}, ...highlighted(item.text, needle)),
        );
    lines.push({ start: item.start, node });
    nodes.push(node);
  }
  if (!nodes.length) nodes.push(el('p', { class: 'none', text: 'Nothing in the transcript matches.' }));
  $('panel').replaceChildren(...nodes);
}

function renderSide() {
  const has = {
    transcript: view.cues.length > 0,
    chapters: view.chapters.length > 0,
    // A viewer reading the comments when they are turned off keeps the tab, to be told so.
    comments: view.comments !== 'off' || view.isOwner || tab === 'comments',
    documents: view.isOwner || view.documents.length > 0,
    insights: view.isOwner,
  };
  if (!tabPicked || !has[tab]) tab = TABS.find((name) => has[name]) || null;
  $('side').hidden = !tab;
  for (const name of TABS) {
    const button = $(`tab-${name}`);
    button.hidden = !has[name];
    button.setAttribute('aria-selected', String(name === tab));
    button.tabIndex = name === tab ? 0 : -1;
  }
  if (tab) revealTab($(`tab-${tab}`));
  const listed = tab === 'transcript' || tab === 'chapters';
  $('find').hidden = tab !== 'transcript';
  $('transcript-files').hidden = tab !== 'transcript' || !view.transcripts;
  if (view.transcripts) {
    $('transcript-text').href = view.transcripts.text;
    $('transcript-srt').href = view.transcripts.srt;
  }
  $('panel').hidden = !listed;
  $('panel').setAttribute('aria-labelledby', `tab-${listed ? tab : 'transcript'}`);
  $('comments-panel').hidden = tab !== 'comments';
  $('documents-panel').hidden = tab !== 'documents';
  $('insights-panel').hidden = tab !== 'insights';
  fixes.show(tab === 'transcript');
  if (listed) renderLines();
  insights.open(tab === 'insights');
  documents.open(tab === 'documents');
}

/** Scrolls the row of tabs, and only it, so that the chosen tab is in sight. */
function revealTab(button) {
  const row = button.parentElement;
  const box = button.getBoundingClientRect();
  const frame = row.getBoundingClientRect();
  if (box.left < frame.left) row.scrollLeft -= frame.left - box.left;
  else if (box.right > frame.right) row.scrollLeft += box.right - frame.right;
}

/** Draws the list again even though the video is the same: a line was opened, closed or corrected. */
function redrawLines() {
  sideKey = '';
  renderSide();
}

function showTab(name) {
  tab = name;
  tabPicked = true;
  renderSide();
}

for (const name of TABS) $(`tab-${name}`).addEventListener('click', () => showTab(name));
// Left and right arrows move between tabs, as people expect from a tab list.
$('tab-transcript').parentElement.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
  const shown = TABS.filter((name) => !$(`tab-${name}`).hidden);
  const next = shown[shown.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : -1)];
  if (!next) return;
  event.preventDefault();
  showTab(next);
  $(`tab-${next}`).focus();
});
$('find').addEventListener('input', renderSide);

// ------------------------------------------------------------------ status ---

const STEP_LABELS = {
  check: 'Checking the file',
  combine: 'Combining the clips',
  video: 'Converting for smooth playback',
  transcript: 'Transcribing',
  describe: 'Writing the title, summary and chapters',
  edit: 'Applying your edits',
};
const FAIL_LABELS = {
  check: 'This file was not accepted',
  combine: 'The clips could not be combined',
  video: 'Converting this video failed, so it plays in its original format',
  transcript: 'The transcript could not be made',
  describe: 'The title and summary could not be written',
  edit: 'Your edits could not be applied',
};

const isWorking = (step) => step && (step.state === 'waiting' || step.state === 'running');
// A video joined from clips has nothing to play until the joining is done, and never if that failed.
const playable = () => !!(view.sources.mp4 || view.sources.webm);
const NOTHING_TO_PLAY = {
  processing: 'This video is being put together. It will play here when it is ready.',
  failed: 'This video could not be made.',
};
const UPLOAD_NOT_READY = 'This video is being checked and converted for playing in the browser. It will play here when it is ready.';

function renderStatus() {
  const box = $('status');
  const rows = [];
  if (view.status === 'uploading') rows.push(el('div', { text: 'This recording is still in progress. Reload when it is finished to see all of it.' }));
  const running = Object.entries(view.steps).find(([, step]) => step.state === 'running');
  const waiting = Object.entries(view.steps).find(([, step]) => step.state === 'waiting');
  const active = running || waiting;
  if (active) {
    const [name, step] = active;
    const text = step.text && name !== 'video' ? step.text : STEP_LABELS[name];
    const percent = typeof step.fraction === 'number' ? ` ${Math.round(step.fraction * 100)}%` : '';
    rows.push(el('div', { text: `${text}…${percent}` }));
    if (typeof step.fraction === 'number') {
      const fill = el('i');
      fill.style.width = `${Math.round(step.fraction * 100)}%`;
      rows.push(el('div', { class: 'bar' }, fill));
    }
    if (name !== 'edit' && view.status === 'ready') rows.push(el('div', { class: 'muted small', text: 'You can watch and share while this finishes.' }));
  }
  if (view.isOwner) {
    for (const [name, step] of Object.entries(view.steps)) {
      // Only a recording can play as it was sent when converting fails.
      const label = name === 'video' && !view.sources.webm ? 'This video could not be converted' : FAIL_LABELS[name] || name;
      if (step.state === 'failed') rows.push(el('div', { class: 'small', text: `${label}: ${step.text}` }));
    }
  }
  box.replaceChildren(...rows);
  box.hidden = rows.length === 0;
}

// ------------------------------------------------------------------- owner ---

function renderOwner() {
  const editor = view.editor;
  $('owner-card').hidden = !view.isOwner;
  $('rename').hidden = !view.isOwner;
  if (!view.isOwner) return;

  const editing = isWorking(view.steps.edit);
  const busy = view.status !== 'ready' || editing;
  $('edited').hidden = !view.edited;
  $('editor').hidden = view.edited || !editor.canEdit;
  $('restore').disabled = busy;
  $('rework').disabled = busy;
  $('apply').disabled = busy;
  $('regenerate').hidden = !editor.canRegenerate;
  $('regenerate').disabled = busy || isWorking(view.steps.transcript) || isWorking(view.steps.describe);
  $('language-row').hidden = !editor.canRegenerate;
  $('language-hint').hidden = !editor.canRegenerate;
  $('language').disabled = $('regenerate').disabled;
  showLanguage(editor.speechLanguage);

  if (view.edited && editor.current) {
    const done = [];
    const { trimStart, trimEnd, removeSilences, removeFillers, sections } = editor.current;
    if (trimStart || trimEnd) done.push(`trimmed to ${clock(trimStart)}–${clock(trimEnd || editor.sourceMs / 1000)}`);
    if (sections.length) done.push(`${count(sections.length, 'section')} cut out`);
    if (removeSilences) done.push('long pauses shortened');
    if (removeFillers) done.push('filler words removed');
    const saved = Math.max(0, Math.round((editor.sourceMs - view.durationMs) / 1000));
    $('edited-text').textContent = `This video is edited: ${done.join(', ')}. ${clock(saved)} shorter than the full recording, which is kept.`;
  }

  $('trim-end').placeholder = clock(editor.sourceMs / 1000);
  const { silences, fillers } = editor;
  $('cut-silences').disabled = silences.count === 0;
  $('cut-silences-text').textContent = silences.count
    ? `Shorten long pauses (${silences.count} found, about ${clock(silences.seconds)} saved)`
    : 'Shorten long pauses (none found)';
  $('cut-fillers').disabled = fillers.count === 0;
  $('cut-fillers-text').textContent = fillers.count
    ? `Remove filler words like "um" and "uh" (${fillers.count} found)`
    : 'Remove filler words like "um" and "uh" (none found)';
  $('redo-hint').hidden = !view.cues.some((cue) => cue.fixed);
  cuts.draw();
}

function readEdit() {
  const start = parseClock($('trim-start').value);
  const end = parseClock($('trim-end').value);
  if ($('trim-start').value.trim() && start === null) throw new Error('Write the start as minutes:seconds, like 0:12.');
  if ($('trim-end').value.trim() && end === null) throw new Error('Write the end as minutes:seconds, like 1:30.');
  return {
    trimStart: start || 0,
    trimEnd: end || 0,
    removeSilences: $('cut-silences').checked && !$('cut-silences').disabled,
    removeFillers: $('cut-fillers').checked && !$('cut-fillers').disabled,
    sections: cuts.sections(),
  };
}

let previewTimer = null;
function preview() {
  cuts.draw();
  clearTimeout(previewTimer);
  previewTimer = setTimeout(async () => {
    try {
      const plan = await api('POST', `/videos/${id}/edit?preview=1`, readEdit());
      $('preview').textContent = plan.removedSeconds
        ? `Removes ${clock(Math.round(plan.removedSeconds))}, leaving ${clock(Math.round(plan.remainingSeconds))}.`
        : '';
    } catch (error) {
      $('preview').textContent = error.message;
    }
  }, 250);
}
for (const name of ['trim-start', 'trim-end', 'cut-silences', 'cut-fillers']) $(name).addEventListener('input', preview);

$('start-now').addEventListener('click', () => {
  $('trim-start').value = clock(video.currentTime);
  preview();
});
$('end-now').addEventListener('click', () => {
  $('trim-end').value = clock(video.currentTime);
  preview();
});

$('editor').addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const result = await api('POST', `/videos/${id}/edit`, readEdit());
    setState($('edit-state'), result.changed ? '' : 'Nothing to change', '');
    $('preview').textContent = '';
    await refresh();
  } catch (error) {
    setState($('edit-state'), error.message, 'bad');
  }
});

/** Puts an edit into the form; with nothing given, the form is emptied. */
function fillEditor({ trimStart = 0, trimEnd = 0, removeSilences = false, removeFillers = false, sections = [] } = {}) {
  $('trim-start').value = trimStart ? fineClock(trimStart) : '';
  $('trim-end').value = trimEnd ? fineClock(trimEnd) : '';
  $('cut-silences').checked = removeSilences;
  $('cut-fillers').checked = removeFillers;
  cuts.fill(sections);
}

/** Goes back to the full recording. `keep` leaves the edit that was applied in the form, to change it and apply it again. */
async function restore(keep) {
  const applied = view.editor.current;
  try {
    await api('DELETE', `/videos/${id}/edit`);
    fillEditor(keep && applied ? applied : undefined);
    setState($('edit-state'), keep ? 'Full recording restored. Change the edits below, then apply them again.' : 'Full recording restored', 'ok');
    await refresh();
    if (keep) preview();
  } catch (error) {
    setState($('edit-state'), error.message, 'bad');
  }
}
$('restore').addEventListener('click', () => restore(false));
$('rework').addEventListener('click', () => restore(true));

// ---------------------------------------------------------------- language ---

let languageShown = '';
/** The spoken language choice: the owner's own, or the server's setting, which may be to hear it. */
function showLanguage(setting) {
  const heard = view.language && view.language.source !== 'user' ? ` (${view.language.name})` : '';
  const first = setting === 'auto' ? `Detect automatically${heard}` : `As set on the server: ${languageName(setting) || setting}`;
  const chosen = view.language?.source === 'user' ? view.language.code : '';
  const key = `${first}|${chosen}`;
  // Rebuilding the list would close it under someone who is choosing.
  if (key === languageShown || document.activeElement === $('language')) return;
  languageShown = key;
  $('language').replaceChildren(el('option', { value: '', text: first }), ...LANGUAGES.map(([code, name]) => el('option', { value: code, text: name })));
  $('language').value = chosen;
}

$('language').addEventListener('change', () => {
  const chosen = view.language?.source === 'user' ? view.language.code : '';
  $('regenerate').textContent = $('language').value === chosen ? 'Redo transcript and summary' : 'Redo the transcript in this language';
});

$('regenerate').addEventListener('click', async () => {
  try {
    await api('POST', `/videos/${id}/regenerate`, { language: $('language').value || null });
    $('regenerate').textContent = 'Redo transcript and summary';
    await refresh();
  } catch (error) {
    setState($('edit-state'), error.message, 'bad');
  }
});

$('delete').addEventListener('click', async () => {
  if (!confirm('Delete this video? Its link will stop working. This cannot be undone.')) return;
  try {
    await api('DELETE', `/videos/${id}`);
    location.replace('/');
  } catch (error) {
    setState($('edit-state'), error.message, 'bad');
  }
});

// Renaming happens in place: the title becomes editable, Enter saves, Escape cancels.
const title = $('title');
function stopRenaming(save) {
  if (!renaming) return;
  renaming = false;
  title.contentEditable = 'false';
  $('rename').textContent = 'Rename';
  const next = title.textContent.replace(/\s+/g, ' ').trim();
  if (!save || !next || next === view.title) {
    title.textContent = view.title;
    return;
  }
  view.title = next;
  document.title = next;
  api('PATCH', `/videos/${id}`, { title: next }).catch((error) => setState($('edit-state'), error.message, 'bad'));
}
$('rename').addEventListener('click', () => {
  if (renaming) return stopRenaming(true);
  renaming = true;
  title.contentEditable = 'true';
  $('rename').textContent = 'Save';
  title.focus();
  getSelection().selectAllChildren(title);
  return undefined;
});
title.addEventListener('keydown', (event) => {
  if (!renaming) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    stopRenaming(true);
  } else if (event.key === 'Escape') {
    stopRenaming(false);
  }
});
title.addEventListener('paste', (event) => {
  if (!renaming) return;
  event.preventDefault();
  document.execCommand('insertText', false, event.clipboardData.getData('text/plain').replace(/\s+/g, ' '));
});

// ---------------------------------- comments, reactions, insights, sharing ---

const page = {
  id,
  video,
  seek,
  view: () => view,
  duration: () => (view?.durationMs ? view.durationMs / 1000 : video.duration || 0),
  playable: () => playable(),
  refresh: () => refresh(),
  openComment(commentId) {
    showTab('comments');
    comments.open(commentId);
  },
};
const insights = setUpInsights(page, $('insights-panel'));
const documents = setUpDocuments(page);
const fixes = setUpFixes(page, redrawLines);
const cuts = setUpCuts(page, preview);
const reactions = setUpReactions(page);
const strip = setUpStrip(page);
const comments = setUpComments(page);
const cta = setUpCta({ id, video, token: () => viewToken });
const thumbnail = setUpThumbnail(page);
setUpShare(page);
let wantedComment = Number(params.get('comment')) || 0; // a link can point at one comment

function showTalk(data) {
  // The answer names the cut and the comments setting it is for. When either is
  // not what this page shows, the owner changed it: the page asks again, so who
  // may comment, and the Comments tab itself, follow.
  const [version, setting] = data.rev.split('.');
  if (view && (Number(version) !== view.version || setting !== view.comments)) refresh();
  comments.show(data);
  reactions.show(data);
  strip.show(data);
  const total = comments.count();
  $('tab-comments').textContent = total ? `Comments (${total})` : 'Comments';
  openWanted();
}

/** Opens the comment a link pointed at, once both the page and the comments have loaded. */
function openWanted() {
  if (!wantedComment || !view || !comments.has(wantedComment)) return;
  page.openComment(wantedComment);
  wantedComment = 0;
}

// The owner's own plays are never counted, so the owner's page does not report them.
trackViewing(video, id, {
  token: () => (view && !view.isOwner ? viewToken : null),
  replace: (token) => token && (viewToken = token),
  renew: async () => {
    viewToken = null;
    await refresh();
  },
});

function renderTalk() {
  $('engage').hidden = view.comments === 'off' || !playable();
  comments.update();
  reactions.update();
}

// ------------------------------------------------------------------- page ---

function render() {
  if (!renaming) {
    title.textContent = view.title;
    document.title = view.title;
  }
  const details = [view.owner, day(view.createdAt), view.durationMs ? clock(view.durationMs / 1000) : null, view.cues.length ? view.language?.name : null];
  $('meta').textContent = details.filter(Boolean).join(' · ');
  // The owner can turn downloading off for viewers.
  $('download').hidden = !view.download;
  if (view.download) $('download').href = view.download;
  $('summary-card').hidden = !view.summary;
  $('summary').textContent = view.summary;
  video.hidden = !playable();
  $('player-note').hidden = playable();
  $('player-note').textContent = view.uploaded && view.status === 'processing' ? UPLOAD_NOT_READY : NOTHING_TO_PLAY[view.status] || '';
  player.show(view);
  cta.show(view.cta);
  renderStatus();
  renderSide();
  renderOwner();
  if (view.isOwner) thumbnail.update();
  documents.update();
  renderTalk();
  openWanted();
}

/** The header links for someone who is signed in, whether or not they may watch. */
function showSignedIn(me) {
  if (!me || signedIn) return;
  signedIn = true;
  $('library-link').hidden = false;
  showActivityLink();
}

/** In place of the video: a password form, a prompt to sign in, or a plain refusal. */
function showRefusal({ access, me }) {
  video.pause();
  if ($('share-dialog').open) $('share-dialog').close();
  $('watch').hidden = true;
  document.title = workspaceName() || 'Video';
  showGate($('gate'), { id, access, me, onOpen: refresh });
  showSignedIn(me);
}

async function refresh() {
  clearTimeout(pollTimer);
  let answer = null;
  try {
    answer = await fetchWatch(id);
  } catch (error) {
    if (error.status === 404) {
      location.reload();
      return;
    }
    pollTimer = setTimeout(refresh, 5000);
    return;
  }
  if (!answer.view) {
    showRefusal(answer);
    return;
  }
  // After an edit or a restore, comment and reaction times are those of the new cut; fetch them now rather than at the next check.
  const recut = view && view.version !== answer.view.version;
  view = answer.view;
  // One token serves the whole visit; the page asks for another only when the server says so.
  viewToken ||= view.viewToken;
  $('gate').hidden = true;
  $('watch').hidden = false;
  render();
  // Comments are followed from the first answer on; a refusal there means who can watch has changed.
  page.talk ||= followTalk(id, showTalk, refresh);
  if (recut) page.talk.check();
  showSignedIn(view.me);
  const working = !['ready', 'failed'].includes(view.status) || Object.values(view.steps).some(isWorking);
  if (working) pollTimer = setTimeout(refresh, 2500);
}

refresh();
