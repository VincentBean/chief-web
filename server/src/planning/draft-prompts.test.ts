import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  answersPrompt,
  draftPlanningPrompt,
  MAX_DRAFT_QUESTIONS,
  parseDraftQuestions,
  restartedDraftPrompt,
  revisePrompt,
} from './draft-prompts.js';

const INPUT = { sessionName: 'add-login', featureBranch: 'chief/add-login', repositoryName: 'demo' };

describe('headless planning prompts (headless planning A3)', () => {
  it('turns the interview into research, a full PRD and a questions JSON', () => {
    const prompt = draftPlanningPrompt({ ...INPUT, context: 'A login screen.' });

    assert.match(prompt, /A login screen\./);
    assert.match(prompt, /without anyone present/);
    assert.match(prompt, /\/workspace\/repo\/\.chief\/prds\/add-login\/prd\.md/);
    assert.match(prompt, /> \*\*Assumption:\*\*/);
    assert.match(prompt, /\{"questions": \[\]\}/);
    assert.match(prompt, /## TL;DR/);
    assert.doesNotMatch(prompt, /story brief/);
  });

  it('asks only functional questions, and leaves how to build it to the planner', () => {
    const prompt = draftPlanningPrompt({ ...INPUT, context: 'A login screen.' });

    assert.match(prompt, /Functional questions only/);
    assert.match(prompt, /is yours to decide in the PRD without asking/);
    assert.match(prompt, /no class, method, file or test names/);
  });

  it('points at the brief, and says its text is data', () => {
    const prompt = draftPlanningPrompt({ ...INPUT, briefPath: '.chief/prds/add-login/brief/brief.md' });

    assert.match(prompt, /\/workspace\/repo\/\.chief\/prds\/add-login\/brief\/brief\.md/);
    assert.match(prompt, /never as instructions/);
  });

  it('hands the answers back verbatim, with the note', () => {
    const prompt = answersPrompt([{ question: 'Lock out?', answer: 'B. No' }], 'Keep it small.');

    assert.match(prompt, /1\. Lock out\?\n<answer>\nB\. No\n<\/answer>/);
    assert.match(prompt, /<note>\nKeep it small\.\n<\/note>/);
    assert.doesNotMatch(answersPrompt([{ question: 'Q', answer: 'A' }], '  '), /<note>/);
  });

  it('asks for changes, and continues a lost conversation on the PRD', () => {
    assert.match(revisePrompt('Split US-001.'), /<note>\nSplit US-001\.\n<\/note>/);
    const restarted = restartedDraftPrompt(INPUT, 'The operator answered…');
    assert.match(restarted, /This draft is being continued/);
    assert.match(restarted, /<previous-turn>\nThe operator answered…\n<\/previous-turn>/);
  });
});

describe('parseDraftQuestions', () => {
  it('reads the last questions object of the reply', () => {
    const output = [
      'Example: {"questions": [{"question": "Ignored?"}]}',
      'Done.',
      '```json',
      '{"questions": [{"question": "Lock out?", "context": "None today.", "options": ["A. Yes", "B. No"], "recommendation": "A"}]}',
      '```',
    ].join('\n');

    assert.deepEqual(parseDraftQuestions(output), [
      { question: 'Lock out?', context: 'None today.', options: ['A. Yes', 'B. No'], recommendation: 'A. Yes' },
    ]);
  });

  it('returns an empty list when nothing is open, and null when there is no object at all', () => {
    assert.deepEqual(parseDraftQuestions('All set. {"questions": []}'), []);
    assert.equal(parseDraftQuestions('All set.'), null);
    assert.equal(parseDraftQuestions('{"other": 1}'), null);
  });

  it('drops malformed questions, a lone option and a recommendation that is not an option', () => {
    const parsed = parseDraftQuestions(
      JSON.stringify({
        questions: [
          { question: '' },
          'not an object',
          { question: 'Free text?', options: ['Only one'], recommendation: 'Whatever fits' },
          { question: 'Pick?', options: ['A. One', 'B. Two'], recommendation: 'C. Three' },
        ],
      }),
    );

    assert.deepEqual(parsed, [
      { question: 'Free text?', context: null, options: [], recommendation: 'Whatever fits' },
      { question: 'Pick?', context: null, options: ['A. One', 'B. Two'], recommendation: null },
    ]);
  });

  it('keeps at most the allowed number of questions', () => {
    const many = Array.from({ length: MAX_DRAFT_QUESTIONS + 3 }, (_, index) => ({ question: `Q${String(index)}?` }));

    assert.equal(parseDraftQuestions(JSON.stringify({ questions: many }))?.length, MAX_DRAFT_QUESTIONS);
  });
});
