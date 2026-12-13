// What the language model is asked for each kind of document: the wording of
// the request and the shape its JSON answer must have. The worker sends these;
// the server turns the answers into Markdown (lib/document-text.mjs).
//
// A transcript that fits in one request is answered whole. A longer one is read
// in parts (a kind can also say how many caption lines it takes at a time): each part gives the lists (steps, points), and a last request
// writes the few lines that describe the whole (title, opening). When the
// parts gave nothing to describe, `overall` returns null and nothing more is
// asked: with nothing to go on, the model would make a document up.

import { clock } from '../lib/edits.mjs';

export const SYSTEM_PROMPT = [
  'You turn the transcript of a screen recording into a short document for people who have not watched it.',
  'Rules:',
  '- Use only what is said in the transcript. Never add names, numbers, steps, causes or details that are not in it.',
  '- When the transcript does not say something a field asks for, leave that field empty: "" or [].',
  '- Do not name a person unless the transcript states the name. Never guess who is speaking.',
  '- Keep numbers, names of buttons and names of things exactly as they are said.',
  '- Write in the language of the transcript.',
  '- Plain text only in every field: no markdown, no emoji, no quotation marks around titles.',
].join('\n');

const text = (maxLength) => ({ type: 'string', maxLength });
const list = (items, maxItems) => ({ type: 'array', maxItems, items });
const object = (properties) => ({ type: 'object', properties });

/** A time may only be one that begins a line of the transcript that was given. */
const timeOf = (cues) => ({ enum: [...new Set(cues.map((cue) => clock(cue.start)))] });

const TIME_RULE = '"time" is the time copied from the beginning of the transcript line where it is said';

// ------------------------------------------------------------------ guide ---

// Each entry says what it is before it is worded. Asked for one list of steps,
// the model turns every line of the recording into a step: a test result, the
// state of a fix, even the goodbye. With a kind to choose, it sorts them itself,
// and the server leaves out what it marked "skip".
//
// So the model goes through the recording line by line, and a request must leave room for an entry per line (and a
// few more, where one line holds two steps). A guide is therefore written from at most LINES_PER_REQUEST caption lines
// at a time: with more, the answer would stop before the recording does.
const LINES_PER_REQUEST = 16;
const stepsSchema = (cues) => list(object({ time: timeOf(cues), kind: { enum: ['step', 'note', 'skip'] }, action: text(160), detail: text(260) }), cues.length + 2);
const STEPS_RULE =
  'steps: what the recording shows, one entry for each thing, in the order the recording goes through them. For each entry, ' +
  `${TIME_RULE}, "kind" is "step" for something the reader does or looks at, "note" for a fact to keep in mind ` +
  '(a limit, a warning, a known problem, a test result, a date) and "skip" for a greeting, a goodbye, thanks, ' +
  'or a line that only announces what comes next, ' +
  '"action" is an instruction to the reader of 3 to 10 words that starts with a verb and names the thing it is about ' +
  '(for a note: the fact in a few words), and ' +
  '"detail" is one sentence on what happens or what to know there, as the recording says it, or "" when nothing more is said.';
// Asked first in a part, so the model has said what the part is about before it lists anything.
const COVERS_RULE = 'covers: one sentence saying what this part of the recording shows or explains.';
const GUIDE_TITLE = 'title: what this guide helps someone do, in at most 9 words. No final period.';
const GUIDE_INTRO = 'intro: one sentence saying what the guide covers.';

const guide = {
  linesPerRequest: LINES_PER_REQUEST,
  whole: (cues) => ({
    ask: `Write a step-by-step guide to what this recording shows, as JSON:\n- ${[GUIDE_TITLE, GUIDE_INTRO, STEPS_RULE].join('\n- ')}`,
    // A guide without steps is no guide: the answer must hold at least one entry.
    schema: object({ title: text(120), intro: text(300), steps: { ...stepsSchema(cues), minItems: 1 } }),
  }),
  part: (cues) => ({
    ask: `Write the part of a step-by-step guide that this part of the recording gives, as JSON:\n- ${[COVERS_RULE, STEPS_RULE].join('\n- ')}`,
    schema: object({ covers: text(200), steps: stepsSchema(cues) }),
  }),
  gather: (answers) => ({
    covers: answers.map((answer) => answer.covers).filter(Boolean),
    steps: answers.flatMap((answer) => answer.steps || []),
  }),
  overall: (gathered) =>
    gathered.steps.some((step) => step.kind !== 'skip')
      ? {
          ask:
            `A guide was written from one recording. Its consecutive parts show this:\n\n${gathered.covers.map((part) => `- ${part}`).join('\n')}\n\n` +
            `These are the steps of the guide, in order:\n\n${gathered.steps.filter((step) => step.kind !== 'skip').map((step, index) => `${index + 1}. ${step.action}`).join('\n')}\n\n` +
            `Write these as JSON:\n- ${[GUIDE_TITLE, GUIDE_INTRO].join('\n- ')}`,
          schema: object({ title: text(120), intro: text(300) }),
        }
      : null,
};

// -------------------------------------------------------------------- bug ---

// As in a guide, each entry says what it is first, so a line that only introduces the problem can be left out.
const reproSchema = (cues, max) => list(object({ time: timeOf(cues), kind: { enum: ['do', 'skip'] }, action: text(160) }), max);
const BUG_TITLE = 'title: the problem in at most 12 words. No final period.';
const BUG_SUMMARY = 'summary: 1 to 3 sentences describing the problem the recording shows or reports.';
const REPRO_RULE =
  'steps: how to get to the problem: one entry for each thing the person does, or says they did, before the problem shows, in order, ' +
  'ending with the action that sets the problem off. For each entry, ' +
  `${TIME_RULE}, "kind" is "do" for an action on the way to the problem and "skip" for a line that only introduces the recording, ` +
  'and "action" is one short instruction that starts with a verb. When the recording only says in which situation the problem ' +
  'appears, that situation is the one step.';
const EXPECTED_RULE = 'expected: what should happen, in one sentence, as far as the recording says.';
const ACTUAL_RULE = 'actual: what happens instead, in one sentence.';
const ENVIRONMENT_RULE =
  'environment: the browser, device, operating system, app version or account that the recording names. "" when it names none. Do not guess.';
const BUG_NOTES =
  'notes: what else the recording says about the problem, one sentence each: an error message, when it started, a workaround, who is affected, the state of a fix. ' +
  '[] when it says nothing more.';

// Asked before anything else: with no way to say "there is none", the model reports a problem that the recording does not have.
const FOUND_RULE =
  'found: "yes" when the recording shows or reports something that goes wrong or does not work as it should, "no" when it does not. ' +
  'When it is "no", leave every other field empty.';

const bug = {
  whole: (cues) => ({
    ask:
      'Write a bug report about the problem in this recording, as JSON. Report only the problem; leave out everything in the recording that works as it should.\n' +
      `- ${[FOUND_RULE, BUG_TITLE, BUG_SUMMARY, REPRO_RULE, EXPECTED_RULE, ACTUAL_RULE, ENVIRONMENT_RULE, BUG_NOTES].join('\n- ')}`,
    schema: object({
      found: { enum: ['yes', 'no'] }, title: text(140), summary: text(500), steps: { ...reproSchema(cues, 10), minItems: 1 }, expected: text(260), actual: text(260), environment: text(200), notes: list(text(240), 5),
    }),
  }),
  part: (cues) => ({
    ask:
      'This part may show or report a problem (a bug). Write these as JSON, only about the problem; leave out everything that works as it should.\n' +
      `- problem: 1 to 3 sentences saying what this part tells about the problem. "" when this part does not mention a problem.\n- ${[REPRO_RULE, ENVIRONMENT_RULE, BUG_NOTES].join('\n- ')}`,
    schema: object({ problem: text(500), steps: reproSchema(cues, 8), environment: text(200), notes: list(text(240), 3) }),
  }),
  gather: (answers) => ({
    problems: answers.map((answer) => answer.problem).filter(Boolean),
    steps: answers.flatMap((answer) => answer.steps || []),
    environment: answers.map((answer) => answer.environment).filter(Boolean).join('; '),
    notes: answers.flatMap((answer) => answer.notes || []),
  }),
  overall: (gathered) =>
    gathered.problems.length
      ? {
          ask:
            `These notes about a problem were written from consecutive parts of one recording:\n\n${gathered.problems.map((problem) => `- ${problem}`).join('\n')}\n\n` +
            `Write these as JSON, using only the notes:\n- ${[BUG_TITLE, BUG_SUMMARY, EXPECTED_RULE, ACTUAL_RULE].join('\n- ')}`,
          schema: object({ title: text(140), summary: text(500), expected: text(260), actual: text(260) }),
        }
      : null,
};

// ------------------------------------------------------------------ notes ---

const POINTS_RULE = 'keyPoints: the main things said, most important first, one sentence each, with the numbers and names that were said.';
const DECISIONS_RULE =
  'decisions: only what the recording itself says was decided, chosen or agreed, one sentence each. A fact, a status or a plan is not a decision. ' +
  '[] when it states none, which is the usual case for a recording by one person.';
const ACTIONS_RULE =
  'actionItems: things the recording asks someone to do afterwards or says someone will do. A fact or the date of a meeting is not an action item. ' +
  'For each, "kind" is "task" for something a person is asked to do, or says they will do, once the recording is over, ' +
  'and "how-to" for a step of an explanation of how something is done, ' +
  '"task" is the thing to do, as a short instruction that starts with a verb, ' +
  '"owner" is the name of the person who should do it, only when the transcript says that name, else "" (a word like me, you or team is not a name), ' +
  'and "due" is by when, only as said, else "". [] when there are none.';
const NOTES_TITLE = 'title: what the recording is about, in at most 9 words. No final period.';
const OVERVIEW_RULE = 'overview: 1 or 2 sentences saying what the recording covers.';
// Each entry says what it is first: in a recording that explains how to do something, the model
// lists every step as an action item, and the server leaves out what it marked "how-to".
const actionsSchema = (max) => list(object({ kind: { enum: ['task', 'how-to'] }, task: text(220), owner: text(60), due: text(60) }), max);

const notes = {
  whole: () => ({
    ask: `Write notes on this recording for someone who was not there, as JSON:\n- ${[NOTES_TITLE, OVERVIEW_RULE, POINTS_RULE, DECISIONS_RULE, ACTIONS_RULE].join('\n- ')}`,
    // Whatever a recording says, it has a main point: without one asked for, a very short recording can come back with none.
    schema: object({ title: text(120), overview: text(400), keyPoints: { ...list(text(260), 10), minItems: 1 }, decisions: list(text(260), 6), actionItems: actionsSchema(8) }),
  }),
  part: () => ({
    ask: `Write notes on this part for someone who was not there, as JSON:\n- ${[POINTS_RULE, DECISIONS_RULE, ACTIONS_RULE].join('\n- ')}`,
    schema: object({ keyPoints: list(text(260), 6), decisions: list(text(260), 4), actionItems: actionsSchema(5) }),
  }),
  gather: (answers) => ({
    keyPoints: answers.flatMap((answer) => answer.keyPoints || []),
    decisions: answers.flatMap((answer) => answer.decisions || []),
    actionItems: answers.flatMap((answer) => answer.actionItems || []),
  }),
  overall: (gathered) =>
    gathered.keyPoints.length
      ? {
          ask:
            `These are the key points of one recording, in order:\n\n${gathered.keyPoints.map((point) => `- ${point}`).join('\n')}\n\n` +
            `Write these as JSON:\n- ${[NOTES_TITLE, OVERVIEW_RULE].join('\n- ')}`,
          schema: object({ title: text(120), overview: text(400) }),
        }
      : null,
};

// ---------------------------------------------------------------- message ---

const MESSAGE_RULE =
  'message: 2 to 4 sentences to send together with the link to this recording, written by the person who recorded it, as "I". ' +
  'Say what the recording is about, then its most important point: the main news, what was decided, or what the reader has to do. ' +
  'No greeting, no sign-off, no link.';

const message = {
  whole: () => ({ ask: `Write a short message to go with this recording, as JSON:\n- ${MESSAGE_RULE}`, schema: object({ message: text(700) }) }),
  part: () => ({
    ask: 'Write this as JSON:\n- summary: 2 or 3 sentences saying what this part covers and anything it asks the viewer to do.',
    schema: object({ summary: text(600) }),
  }),
  gather: (answers) => ({ summaries: answers.map((answer) => answer.summary).filter(Boolean) }),
  overall: (gathered) =>
    gathered.summaries.length
      ? {
          ask:
            `These notes describe consecutive parts of one recording:\n\n${gathered.summaries.map((summary, index) => `Part ${index + 1}: ${summary}`).join('\n')}\n\n` +
            `Write a short message to go with this recording, as JSON:\n- ${MESSAGE_RULE}`,
          schema: object({ message: text(700) }),
        }
      : null,
};

export const KINDS = { guide, bug, notes, message };
