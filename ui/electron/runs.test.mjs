/**
 * The fold §11.7 asks for, held to two things: what a run is, and that the room draws it.
 *
 * A rule inside a component cannot be called here (there is no harness for the renderer), so the
 * rule lives in `../src/runs.mjs` and this file calls it. The second half reads `App.jsx`, because
 * a rule nothing draws is a rule the window does not have — the shape `topics-of.test.mjs` uses
 * for the same reason.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { runsOf } from '../src/runs.mjs'

const HERE = import.meta.dirname
const VIEW = readFileSync(join(HERE, '..', 'src', 'App.jsx'), 'utf8')

const PEOPLE = {
  me: { name: 'Me', bot: false },
  editor: { name: 'Editor', bot: true },
  researcher: { name: 'Researcher', bot: true },
  echo: { name: 'Echo', bot: true },
}

/** One message, with only the facts the fold reads. */
function said(id, sender, chain, depth) {
  return { id, sender, chain, depth }
}

test('a run two bots had with each other is one row', () => {
  const shown = runsOf(
    [said('a', 'editor', 'a', 0), said('b', 'researcher', 'a', 1)],
    PEOPLE,
  )
  assert.equal(shown.length, 1, 'two messages of one bot-to-bot run are one row, not two')
  assert.equal(shown[0].kind, 'run')
  assert.equal(shown[0].count, 2)
  assert.deepEqual(shown[0].names, ['Editor', 'Researcher'], 'the names are the senders, in the order they spoke')
  assert.equal(shown[0].depth, 1, 'the root is hop 0, so its reply is 1')
})

test('a run of one message is drawn as a row', () => {
  const shown = runsOf([said('a', 'editor', 'a', 0)], PEOPLE)
  assert.deepEqual(shown.map((row) => row.kind), ['message'], 'a single message is not a run to fold')
})

test('a run a person spoke in is drawn as its rows', () => {
  const shown = runsOf(
    [said('a', 'editor', 'a', 0), said('b', 'me', 'a', 1), said('c', 'researcher', 'a', 2)],
    PEOPLE,
  )
  assert.deepEqual(
    shown.map((row) => row.kind),
    ['message', 'message', 'message'],
    'a person in the run is what a reader is looking for, so the run is not folded over them',
  )
})

test('the count is the messages and the depth the deepest hop', () => {
  const shown = runsOf(
    [
      said('a', 'editor', 'a', 0),
      said('b', 'researcher', 'a', 1),
      said('c', 'editor', 'a', 2),
      said('d', 'researcher', 'a', 3),
    ],
    PEOPLE,
  )
  assert.equal(shown[0].count, 4, 'four messages is four exchanges, not three replies and not three hops')
  assert.equal(shown[0].depth, 3)
  assert.deepEqual(shown[0].names, ['Editor', 'Researcher'], 'the same bot speaking twice is named once')
})

test('a run stands where its first message stood, and other rows keep their order', () => {
  const shown = runsOf(
    [
      said('a1', 'editor', 'a', 0),
      said('x', 'me', 'x', 0),
      said('a2', 'researcher', 'a', 1),
      said('y', 'me', 'y', 0),
    ],
    PEOPLE,
  )
  assert.deepEqual(
    shown.map((row) => (row.kind === 'run' ? `run:${row.chain}` : row.message.id)),
    ['run:a', 'x', 'y'],
    'the fold replaces the run’s rows in place, and the rows around it do not move relative to each other',
  )
})

test('a sender this window cannot name is not folded', () => {
  const shown = runsOf(
    [said('a', 'editor', 'a', 0), said('b', 'someone-gone', 'a', 1)],
    PEOPLE,
  )
  assert.deepEqual(
    shown.map((row) => row.kind),
    ['message', 'message'],
    'an unknown sender might be a person, and only `bot === true` says otherwise',
  )
})

test('the room list is drawn from the fold rule', () => {
  assert.match(VIEW, /from '\.\/runs\.mjs'/, 'the window imports the fold rule it draws')
  assert.match(VIEW, /runsOf\(/, 'and calls it on the room’s messages')
  assert.match(VIEW, /data-run-fold/, 'a folded run is a row a reader can open')
  assert.match(VIEW, /ui\.chat\.run-fold/, 'and it says how many exchanges, in the catalogue’s words')
  assert.match(VIEW, /ui\.chat\.run-depth/, 'with the depth the design asks for beside it')
})
