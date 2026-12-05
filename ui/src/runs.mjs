/**
 * Which of a room's rows are one agent-to-agent run, and what one run is.
 *
 * **The grouping is the kernel's fact.** `docs/design/agent-lifecycle.md` §11.7 says an
 * agent-to-agent run collapses into one line — *"5 exchanges between Editor and Researcher"* —
 * expandable, with the depth shown. What a run *is* needs no rule of this file's: `chain` is the
 * root of the run a message belongs to and `depth` is how many hops from that root
 * (`src/delivery.ts`), and both reach the window on every message (`ui/electron/snapshot.js`).
 * This file only decides which of those chains are drawn folded, and what the folded line says.
 *
 * **Which runs fold.** A run folds when it carries more than one message and every one of them a
 * bot wrote. A run of a single message is an ordinary row — folding it would take a line out of
 * the room and give nothing back. A run a person spoke in is drawn as its rows, because a person
 * interrupting bots is the one part of the exchange a reader is looking for; folding it would hide
 * exactly that. And a chunk whose sender this window cannot name is not folded: an unknown sender
 * may be a person, and `bot === true` is the only thing that says otherwise.
 *
 * **What the line says.** The count is the messages in the run, not the replies and not the hops —
 * the design's own word for the unit is a message (`agent-lifecycle.md` §11.5, "a burst of short
 * exchanges uses few hops"), so counting hops would make the count and the depth the same number.
 * The depth is the deepest hop in the run: the root is `0`, and the number says how far from it
 * the exchange went. The names are the senders in the order they first spoke, so a two-bot run
 * reads *"between Editor and Researcher"* and the caller joins them in its own language
 * (`joinList()` in `catalogue.mjs`) — this file returns the list and is not allowed to know a
 * sentence.
 *
 * **Why this lives in a file of its own.** There is no harness for the renderer, so a rule inside
 * a component cannot be called by a test; `ui/electron/runs.test.mjs` imports this one and calls
 * it, and reads `App.jsx` to check that the room list is drawn from it. The same reason
 * `room-to-open.mjs` and `topics-of.mjs` exist.
 */

/**
 * A room's rows, in the order the room draws them.
 *
 * `people` is the window's own sender map (`whoSaid` in `App.jsx`): `{ id: { name, bot } }`.
 * Every item is one of two shapes:
 *
 * - `{ kind: 'message', message }` — a row the room draws as it always has;
 * - `{ kind: 'run', chain, messages, count, depth, names }` — a folded run, standing where its
 *   first message stood, holding the whole chain in the order the store wrote it.
 */
export function runsOf(messages, people) {
  const personOf = (id) => (people ? people[id] : undefined) ?? null

  // Group by the kernel's `chain`, keeping the order the store wrote. A message whose `chain` is
  // missing falls back to its own id, which is the kernel's rule for a message that caused
  // nothing (`src/delivery.ts`): it roots a run of one, and a run of one never folds.
  const byChain = new Map()
  for (const message of messages) {
    const chain = message.chain ?? message.id
    const run = byChain.get(chain)
    if (run) run.push(message)
    else byChain.set(chain, [message])
  }

  const shown = []
  const placed = new Set()
  for (const message of messages) {
    const chain = message.chain ?? message.id
    if (placed.has(chain)) continue
    placed.add(chain)
    const run = byChain.get(chain)
    // `bot === true` and nothing weaker: an unknown sender is not a person, but it is not a bot
    // this window can vouch for either, and the fold's whole point is that no person is inside.
    const foldable = run.length > 1 && run.every((one) => personOf(one.sender)?.bot === true)
    if (!foldable) {
      for (const one of run) shown.push({ kind: 'message', message: one })
      continue
    }
    const senders = []
    for (const one of run) if (!senders.includes(one.sender)) senders.push(one.sender)
    shown.push({
      kind: 'run',
      chain,
      messages: run,
      count: run.length,
      depth: run.reduce((deepest, one) => Math.max(deepest, one.depth ?? 0), 0),
      names: senders.map((id) => personOf(id)?.name ?? id),
    })
  }
  return shown
}
