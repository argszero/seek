/**
 * Stage 2 wired to a server: what the bot actually says, as the loop's `Decide`.
 *
 * `turn.ts` finished the runtime and left exactly one value open — `Decide`, whose
 * doc comment says the real one "runs a model with the kernel's tools" — and this is
 * that value. `main.ts` already takes one (`MilestoneOptions.decide`), so nothing
 * above this file has to change to adopt it.
 *
 * **The two stages answer in different currencies, and that is the whole design.**
 * Stage 1 answers with a probability read off the end of a prompt, which is why
 * `watch-server.ts` measures a mask and refuses a cut it could not read. Stage 2
 * answers by **calling a tool**: `agent-lifecycle.md` §4 says the agent says something
 * by calling `say(room, text)`, that nothing is posted on its behalf, and that a turn
 * ending without that call has said nothing at all. So the failure this file exists to
 * prevent is the other one — **model output pasted into a room**, checklist failure
 * mode (a). Nothing below writes `content` anywhere. The text a model writes beside its
 * calls is its own working record, and `say()` is the only writer of a message
 * (`say.ts`, and the same rule the runtime half states in `turn.ts`).
 *
 * Five things happen before the first turn, and each is a refusal rather than a repair:
 *
 * 1. **settle the artifact** — the words, the split between the system line and the
 *    user turn, and the tools the model is offered are one file (`prompts.ts`,
 *. A tool's description is prompt text, so it is not a
 *    string literal in this file.
 * 2. **refuse a server that could not hold the smallest possible turn** —
 *    `requireChatShape` over the assembly with no description and no entries. Refused
 *    here rather than on the first tick, for the reason the watch seam gives: a
 *    runtime bound to a server that cannot answer runs happily and never speaks, and
 *    the only symptom is a silent bot.
 * 3. **refuse a roster that names one model while this server serves another** —
 * `requireServedModel` on the **work** row. The design recorded that
 *    row as belonging to a different server, which is the fact that made the check
 *    role-aware; this is the server it belongs to.
 * 4. **refuse a file that offers a tool this runtime cannot execute.** A prompt
 *    offering `say` and a runtime that does not run it is a model asked for the
 *    impossible; the turn would produce a call nobody answers and a bot that looks
 *    broken without anything having failed.
 * 5. **refuse a roster whose work row does not allow what the prompt offers.** The
 *    tools the model is handed come from the artifact and the allowlist comes from
 *    `agents.yml` — two files, and nothing compared them. `say.ts` does refuse a call
 *    an agent's row forbids, but it refuses **at the call**, after the prompt has
 *    already told the model the tool is there. Bind is the one place both halves are
 *    open, so it is where they are held against each other.
 *
 * Then, on every turn, three steps in the order the design gives them: assemble from
 * the store (identity read **per turn**, so a rename reaches the next one), check the
 * assembled prompt still fits the window, and run one chat turn whose calls are
 * executed in the order the model asked for them.
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { archiveDays, archivePlaceOf, archivedLine, readArchiveDay } from './archive.ts';
import { agentTurnsIn } from './chain.ts';
import { classify } from './gate.ts';
import type { AgentIdentity } from './identity.ts';
import {
  chatTurn,
  requireChatShape,
  requireDeclaredModel,
  type ChatTool,
  type DeclaredEndpoint,
  type LlamaServer,
  type ToolCall,
  type TurnMessage,
  type TurnPart,
} from './llama.ts';
import {
  assembleCompactPrompt,
  assembleWorkPrompt,
  loadCompactArtifact,
  loadWorkArtifact,
  workEntryLines,
  type CompactArtifact,
  type WorkArtifact,
  type WorkValues,
} from './prompts.ts';
import type { Summarise, SummariseInput } from './compact.ts';
import { secondsBetween, type BoxElapsed } from './box.ts';
import {
  BASH_OUTPUT_LIMIT,
  BASH_TIMEOUT_MS,
  placesFor,
  runFenced,
  type FenceRunner,
  type FenceResult,
} from './sandbox.ts';
import { requireServedModel } from './served.ts';
import { scanSkills, skillLinesOf } from './skills.ts';
import type { SeekStore } from './store.ts';
import type { Decide, HandedEntry, TurnContext } from './turn.ts';
import type { Id, MessageMedia, Observation, ScheduleRow, TokenUsage } from './types.ts';

/**
 * The room a bind-time prompt is measured with: an id of the width the store mints.
 *
 * A turn's prompt names the room, and at bind time this bot has no room yet — the
 * first tick may be in one created afterwards. The sample is a fixed string rather
 * than a freshly minted id (`store.ts`'s `newId('oc')`) so that two runs measure the
 * same number: hex digits are not equally likely to be one token. Its width is the
 * width every room id has, which is what makes it the true cost of the *shortest*
 * turn prompt a bot could ever be given.
 */
const ROOM_SAMPLE = 'oc_0000000000000000';

/**
 * What this seam can execute, by the name the artifact offers.
 *
 * **The set is the ruling's list, not a vocabulary invented here.**
 * `docs/host-rulings.md`, "The tools": the work agent's tools are the kernel's registry —
 * `bash / read / write / edit / glob / grep / subagent / submit_rant / boss` — and which
 * of them an agent may call is ordinary per-agent configuration. What ships is the one way
 * a turn speaks (`say`), the five file tools that work inside the bot's own directory, and
 * `bash`, which reaches the machine and is therefore the one tool here whose bound is the
 * operating system's rather than a name check (`sandbox.ts`). `read` is "The observation
 * box" — the uncompacted content "is archived by day", the model is told where, and it
 * "may go and read it". `glob` and `grep` are the registry's own two: what is filed, and
 * which of those files holds a word. `write` and `edit` are the two that keep something:
 * the same directory, and the first way a turn changes what is on the disk rather than only
 * reading it.
 *
 * **The file tools are one surface, and the bound is what makes them one.** Every one of
 * them takes a name relative to `<home>` and refuses a name that leaves it, so the machine
 * is still not reachable through a name: a bot's own directory is what it may read and what
 * it may write, and there is no second place either call can reach. That is also why `edit`
 * is here rather than being a second `write`: a bot that may replace a whole note but not
 * correct one line of it will rewrite the note every time, and a working record rewritten
 * in full every turn is one nobody can read the history of.
 *
 * **`bash` is here because the ruling lists it, and it is the only entry that needed a
 * fence instead of a rule.** A shell names no path, so "relative to the bot's directory" is
 * not a bound it can be given; `sandbox.ts` puts the kernel around it — no writing outside
 * the bot's directory, no network, and none of the person's own files for reading. A
 * machine without that fence refuses the call rather than running it unconfined.
 *
 * **`schedule` is here because §12 rules a bot must be able to keep a promise.** The whole
 * of it already existed — the table, the comparator, the delivery a due row becomes — and
 * the one thing missing was a way for a bot to write a row, which is what makes "I will look
 * at this tomorrow" a sentence that can turn out true. It is the second entry that is not one
 * of the registry's own, beside `say`, and the ruling names those two as exactly where the
 * count of additions stops.
 *
 * A tool named in the artifact and absent here is refused at bind (§ below), so this set
 * and `work-v15.json` are held against each other before the first turn.
 */
const EXECUTABLE = new Set(['say', 'schedule', 'bash', 'read', 'glob', 'grep', 'write', 'edit']);

/**
 * How many times one turn may look something up before it has to answer.
 *
 * A look is a second generation request with the same box in it, so an unbounded loop is
 * an unbounded bill and a bot that never speaks. Three is enough for the shape the ruling
 * describes — read a day, notice the day before it, read that — and a turn that asks a
 * fourth time is refused rather than quietly left unanswered, because a model left
 * mid-look is a turn whose last words were never read by anybody.
 */
const LOOK_ROUNDS = 3;

/** The archive place a bind-time measurement uses, before this bot has a home to read. */
const ARCHIVE_SAMPLE = '/tmp/seek/agents/work/archive (nothing filed yet)';

/** What the caller may say about the turn half; the rest is the artifact's. */
export interface WorkServerOptions {
  /** The turn prompt artifact. The shipped `work-v1.json` when absent. */
  prompt?: WorkArtifact;
  /**
   * How a `bash` call is run, when that tool is offered and used.
   *
   * The real one is `runFenced` (`sandbox.ts`), and it is a seam for the reason `workFetch`
   * is: what this layer has to be held to is that a call reaches a runner with the command
   * the model wrote, not that the machine the test runs on has a working shell.
   */
  bash?: FenceRunner;
}

/**
 * Does this bot's work row leave it unable to answer?
 *
 * One row edit is refused at bind: the role that speaks losing `say` from its own row. It is
 * the edit `README.md` invites, and the only one that leaves a bot woken with a full box and
 * no way to answer — so it throws rather than quietly offering the turn fewer tools.
 *
 * **It is exported because the interface asks the same question about the same refusal.**
 * `ui/electron/host.js` catches a refused bind and has to decide which of the window's two
 * readings the bot belongs to: `quiet` is the model's (`snapshot.js`, `modelNotReadyOf`, which
 * draws "the model is not ready"), and a bot its own roster silenced still has a model bound
 * and answering. A second copy of this rule in the interface is the shape that drifted into
 * the row which took a release to notice, so the rule keeps one home and both callers ask it.
 *
 * `undefined` is not this edit: a bot with no work row never reaches the bind at all
 * (`main.ts`, `sceneOf` refuses such a store first), so there is nothing to refuse here.
 */
export function workRowCannotAnswer(tools: string[] | undefined): boolean {
  return tools !== undefined && !tools.includes('say');
}

/**
 * Bind stage 2 to one bot, over one server, and hand back the loop's `Decide`.
 *
 * Asynchronous only because two of the refusals need the server's answers: a model name
 * and a window are facts `/props` holds and this file does not. Every refusal happens
 * here rather than mid-turn, so a misconfiguration is one error at start-up instead of
 * a bot that quietly says nothing for an afternoon.
 *
 * The returned `Decide` holds the artifact and the tool list, and re-reads the store
 * per turn. Nothing of the bot's identity is captured, which is `identity.ts`'s
 * "pushed, not stored" seen from this side.
 */
export async function workOverServer(
  store: SeekStore,
  botId: Id,
  server: LlamaServer,
  options: WorkServerOptions = {},
): Promise<Decide> {
  const artifact = options.prompt ?? loadWorkArtifact();

  const unknown = artifact.tools.map((tool) => tool.name).filter((name) => !EXECUTABLE.has(name));
  if (unknown.length > 0) {
    throw new Error(
      `the turn prompt offers ${unknown.map((name) => `'${name}'`).join(', ')} and this ` +
        `runtime can only execute ${[...EXECUTABLE].map((name) => `'${name}'`).join(', ')}: ` +
        'a model told to call a tool nobody runs would ask for something that cannot ' +
        'happen, and the turn would end with nothing said and nothing wrong',
    );
  }

  const bot = store.data.bots[botId];
  if (!bot) throw new Error(`unknown bot: ${botId}`);

  // The smallest turn this bot could ever be given: no description to render (that
  // part is skipped), no note about the room (that part is skipped with it), no
  // entries, no roster. A server that cannot hold it cannot serve a single turn,
  // whatever the first real one turns out to be.
  const smallest = assembleWorkPrompt(artifact, {
    bot: bot.name,
    description: '',
    position: '',
    personality: '',
    gender: '',
    room: ROOM_SAMPLE,
    roster: '',
    summary: '',
    archive: ARCHIVE_SAMPLE,
    entries: [],
  });
  // Which of the two kinds of endpoint this is decides what can be asked of it, and the
  // difference is stated rather than smoothed over. A `llama-server` reports its template and
  // its window through `/props`, and the smallest possible turn is measured against that
  // window before anything is bound. A hosted endpoint reports neither: it renders its own
  // template and owns its own window, so the only question it can answer is which model it
  // serves — and that is the one asked, once, so a typo in a model name is a sentence at
  // start-up rather than a turn that fails all afternoon.
  let declared: DeclaredEndpoint | null = null;
  if (typeof server.model === 'string' && server.model !== '') {
    declared = await requireDeclaredModel({ ...server, model: server.model });
    requireServedModel(store, botId, 'work', {
      // A hosted endpoint has no weights path to report, so the name it was asked for is
      // the whole of what it says about itself — and it is the endpoint's own list that said
      // it serves that name.
      modelAlias: declared.model,
      modelPath: '',
    });
  } else {
    const shape = await requireChatShape(
      server,
      { system: smallest.system, user: smallest.rest },
      'the smallest turn prompt',
    );
    requireServedModel(store, botId, 'work', shape);
  }

  // What the model is offered and what this bot's agent may call are two lines in two
  // files: the artifact names the tools, `agents.yml`'s work row allows them. A row
  // edited to drop `say` (the README invites exactly that edit) leaves a bot that opens,
  // lists its rooms, and answers the first thing said to it with a turn error — and every
  // message after. `say.ts` is not the place to catch it: by the time it refuses, the
  // prompt has already promised the model the tool exists, which is the mis-description
  // the refusal below is for.
  //
  // A bot with no work row is nothing to compare against, and it never reaches here from
  // `main.ts` — `sceneOf` refuses a store whose bot has no one to answer before stage 2
  // is bound at all.
  const work = store.agentsOf(botId).find((agent) => agent.role === 'work');
  if (work !== undefined && workRowCannotAnswer(work.tools)) {
    const allowed = work.tools.map((name) => `'${name}'`).join(', ') || 'nothing';
    throw new Error(
      `the roster's work row allows ${allowed} and this turn can answer only through ` +
        "'say': a bot whose row does not list it is woken with a full box and answers none " +
        'of it, which is the one row edit that leaves nothing to fall back on',
    );
  }

  // **The row is a ceiling and the artifact is the offer, so the turn gets what both
  // allow.** The one thing worth refusing is a row that lost `say` — the edit the
  // README invites, and the only one that leaves a bot with a full box and no way to
  // answer. Everything else a narrow row leaves out is a tool this turn is not offered,
  // which costs it a capability and never its voice.
  //
  // A refusal over the whole set used to stand here, and it was wrong in one direction
  // that took a release to show: `agents.yml` is a file the person owns and the artifact
  // is a file this repository ships, so each time a tool was added the two drifted — and
  // a row written by an older first run (`v0.1.17` wrote `[say, read]`, `v0.1.18` offers
  // six) then refused at bind for **every** bot, which the window could only report as a
  // model that was not ready. A ceiling that is quiet about what it excludes cannot do
  // that.
  const offered =
    work === undefined
      ? artifact.tools
      : artifact.tools.filter((tool) => work.tools.includes(tool.name));

  const tools: ChatTool[] = offered.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));

  // The shell's runner, settled once at bind rather than looked up per call: a turn that
  // offered `bash` and then found no way to run one would be the artifact and the runtime
  // disagreeing, which is the failure this whole function's refusals exist to prevent.
  const bash = options.bash ?? runFenced;

  return async (context: TurnContext): Promise<TokenUsage | void> => {
    const values = valuesOf(store, context);
    const assembled = assembleWorkPrompt(artifact, values);
    const pictures = picturesOf(context);

    // The request this turn opens with, and then what it opens *after* a look. A turn
    // that looks nothing up sends exactly this and nothing else, so every prompt
    // measured before this seam carried a tool an answer could come back for is the
    // same request it was measured as.
    const opening: TurnMessage[] = [
      { role: 'system', content: assembled.system },
      {
        role: 'user',
        // A turn whose box holds no picture sends the string it sent before, byte for
        // byte: parts exist to say where a picture goes, and a request with no picture
        // has nothing to say with them.
        content:
          pictures.length === 0
            ? assembled.rest
            : [{ type: 'text', text: assembled.rest }, ...pictures],
      },
    ];

    // A refusal rather than a truncation. This prompt is longer than the one measured
    // at bind time — it carries this turn's entries — and a prompt that overflows is
    // not shortened by llama-server: it shifts the context, keeps 0 leading tokens, and
    // drops the front, which is the system line saying how this agent may speak.
    //
    // **A hosted endpoint is asked nothing here, and the silence is the honest answer.**
    // The check is a token count, and the only tokeniser that counts this prompt correctly
    // is the endpoint's own — which it does not offer. A character estimate would be this
    // file making up a number and refusing a turn over it. What protects the turn instead
    // is that an endpoint answers an over-long prompt with an error rather than by
    // discarding the front of it, so the failure arrives as the endpoint's own words on the
    // turn that caused it instead of as a bot that quietly stopped making sense.
    // The window is checked on the opening request, which is the one whose size this
    // file assembled. A later round carries that plus a day of archive, and it is bounded
    // where the archive is read (`ARCHIVE_READ_LIMIT`) rather than guessed at here: a
    // character estimate of an endpoint's tokeniser is the kind of number this repository
    // refuses to make up.
    if (declared === null) {
      await requireChatShape(
        server,
        { system: assembled.system, user: assembled.rest },
        "this turn's prompt",
      );
    }

    let messages = opening;
    // What the server said this turn read and wrote, handed to `runTurn` to be written
    // on the ledger row — the one place a real cost enters the store. `undefined` when
    // the server reported no usage: this seam does not top the figure up, because the
    // half it would invent is the half nobody measured. A turn that looked something up
    // is two or more requests, and the row is the whole of what they cost, so they are
    // added rather than the last one reported.
    let spent: TokenUsage | null = null;

    // The rounds this turn has spent against `LOOK_ROUNDS`, and the requests it has made.
    // Two counters because they answer two questions: the budget is about how long the
    // turn may keep looking, and a batch that arrives mid-turn refreshes it; the request
    // count is only ever used to name a tool answer the model gave no id for, and an id
    // that repeated would point one answer at another answer's call.
    let round = 0;
    let asked = 0;

    for (;;) {
      const answer = await chatTurn(server, messages, tools);
      asked += 1;
      if (answer.usage !== null) spent = add(spent, answer.usage);

      // `answer.content` is deliberately unread: it is the agent's working record, and
      // there is no path from it to a room (`say.ts`).
      const looked: { call: ToolCall; text: string }[] = [];
      for (const call of answer.toolCalls) {
        // Awaited, because one of them is a shell: every other call answers from the store
        // and returns at once, and a `bash` call returns when the command it started is
        // over — the turn is the only thing waiting, and the window is not blocked by it.
        const text = await run(store, context, call, bash);
        // `say` answers with nothing: it has already done what it was asked, and a turn
        // that only spoke is finished. Anything that answers with words is a look, and a
        // look is only worth making if the model is asked again with the answer in hand.
        if (text !== undefined) looked.push({ call, text });
      }
      if (looked.length === 0) break;

      if (round === LOOK_ROUNDS) {
        throw new Error(
          `the model asked to look something up ${LOOK_ROUNDS + 1} times in one turn ` +
            `(${looked.map((one) => one.call.name).join(', ')} again, after ${LOOK_ROUNDS} ` +
            'answers): each look is another request carrying the whole box, so a turn ' +
            'that keeps looking never answers, and this one is ended rather than left ' +
            'mid-look with words nobody read',
        );
      }

      // The answer goes back as the endpoint's own two shapes: the assistant message the
      // calls are continued from — carrying only the calls whose answers are about to be
      // sent, because the endpoint matches them one for one — and one `tool` message per
      // answer, named by the call it belongs to.
      messages = [
        ...messages,
        {
          role: 'assistant',
          content: answer.content,
          toolCalls: looked.map((one) => one.call),
        },
        ...looked.map((one, index) => ({
          role: 'tool' as const,
          toolCallId: one.call.id ?? `call_${asked}_${index}`,
          content: one.text,
        })),
      ];

      // **The round boundary.** This round's tools have returned and the next model
      // request has not been made, which is the one moment the ruling names for a message
      // that arrived while the turn was working: it "joins it at the round boundary —
      // after this round's tools return, before the next model request. Not a second turn,
      // not an interruption of a running tool, and not held until the turn ends either"
      // (`docs/host-rulings.md`). So the inbox is read here, and what it hands over is
      // written into the request that follows.
      //
      // A turn whose last round only spoke never reaches this line — there is no next
      // request to join — and that is not a dropped message: the delivery woke the bot, so
      // a tick is already queued behind this turn's lock and takes it as the next turn's
      // own entries. Nothing here is a second pending list; the inbox written at delivery
      // *is* the queue, and this is one more reader of it.
      const joined = await joinedMidTurn(store, context.botId);
      if (joined.length > 0) {
        messages = [
          ...messages,
          { role: 'user', content: joinedAs(store, artifact, values, context, joined) },
        ];
        // The one thing the ruling keeps from EMRG for injected messages: a refreshed
        // round budget. The turn was given more to read, so it gets its looks again.
        round = 0;
        continue;
      }

      round += 1;
    }

    return spent ?? undefined;
  };
}

/** Two requests' usage as one figure, for a turn that looked something up. */
function add(sofar: TokenUsage | null, more: TokenUsage): TokenUsage {
  if (sofar === null) return { ...more };
  return {
    input_tokens: sofar.input_tokens + more.input_tokens,
    output_tokens: sofar.output_tokens + more.output_tokens,
  };
}

/**
 * What has arrived for this bot since the turn opened, and may join it.
 *
 * **Stage 0 decides this, not a rule written here.** The injected set is the fast-pass
 * set — an @-mention, a reply to this bot, a direct message, a reminder coming due — and
 * nothing else: a message the rules could not settle has not been read by the judgement
 * yet, and handing it to a running turn would be the work agent answering something on a
 * bot's behalf that no rule and no model asked it to answer.
 *
 * **What is not taken stays on the queue.** `drain` is the atomic take the ruling keeps
 * from EMRG, so everything pending comes off in one step; what may not join goes back to
 * `new`, which is `inbox.ts`'s own idiom for "still waiting" (an entry the chain wall
 * held back is put back the same way). It is not copied and not re-created — it never
 * left the record, so putting it back is taking a mark off, and its arrival position is
 * still the position the queue wants it in. The tick already queued behind this turn's
 * lock then settles it in the ordinary way, which is where a verdict is written and
 * where the judgement is asked.
 */
async function joinedMidTurn(store: SeekStore, botId: Id): Promise<Observation[]> {
  if (!store.hasPending(botId)) return [];

  const taken = await store.drain(botId);
  const joining: Observation[] = [];
  let waiting = false;
  for (const entry of taken) {
    if (classify(store, botId, entry) === 'act') {
      joining.push(entry);
      continue;
    }
    entry.state = 'new';
    waiting = true;
  }
  if (waiting) await store.save();
  return joining;
}

/**
 * The message that carries a mid-turn arrival to the model.
 *
 * **The artifact's own entry line, not a sentence written here.** What arrived is a
 * message like any other, and the words for one are the file's (`workEntryLines`); the
 * facts a line is rendered from are the ones this turn was already asked about, and the
 * clock reading is the turn's own, so an arrival is dated against the instant the box
 * measured rather than a second one taken mid-turn.
 *
 * **A picture travels the way the opening request's pictures do**: the line says one came
 * (`{picture}`), and the bytes are parts on the same message, resolved and bounded by
 * `messagesWithPictures`. A line announcing a picture that the request does not carry is
 * the defect `work-v7` exists to keep out, and it would be no less a defect for arriving
 * a round later.
 */
function joinedAs(
  store: SeekStore,
  artifact: WorkArtifact,
  values: WorkValues,
  context: TurnContext,
  entries: Observation[],
): string | TurnPart[] {
  const now = context.box?.elapsed?.now;
  const lines = workEntryLines(
    artifact,
    values,
    entries.map((entry) => entryOf(store, values.bot, entry, now)),
  );

  const pictures: TurnPart[] = [];
  for (const entry of entries) {
    const media = mediaOf(store, entry);
    if (media !== undefined) {
      pictures.push({ type: 'picture', picture: { key: media.key, mime: media.mime } });
    }
  }
  return pictures.length === 0 ? lines : [{ type: 'text', text: lines }, ...pictures];
}

/** The picture a message carried, when the entry names one that still exists. */
function mediaOf(store: SeekStore, entry: Observation): MessageMedia | undefined {
  if (entry.message_id === undefined || entry.room_id === undefined) return undefined;
  return store
    .messagesOf(entry.room_id)
    .find((message) => message.id === entry.message_id)?.media;
}

/**
 * Do what one call asked, or refuse it by name.
 *
 * A call this runtime cannot read is **not** skipped. Skipping is how a turn that
 * wanted to speak ends silently while every check above still passes, and the same
 * argument as `llama.ts`'s nameless-call refusal applies: the model asked for
 * something, and the honest answer to an unreadable request is an error rather than a
 * shrug dressed as a quiet turn.
 */
function run(
  store: SeekStore,
  context: TurnContext,
  call: ToolCall,
  bash: FenceRunner,
): Promise<string | undefined> | string | undefined {
  if (!EXECUTABLE.has(call.name)) {
    throw new Error(
      `the model called '${call.name}' and this runtime executes only ` +
        `${[...EXECUTABLE].map((name) => `'${name}'`).join(', ')}: the turn prompt and ` +
        'this seam disagree about what the agent may do, which is a bind-time error ' +
        'that arrived at a turn',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(call.arguments);
  } catch (error) {
    throw new Error(
      `the model called ${call.name} with arguments that are not JSON ` +
        `(${(error as Error).message}): ${call.arguments}`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`the model called ${call.name} with ${call.arguments}, which names no arguments`);
  }

  // The file calls answer with words and answer nothing else: none of them posts a message,
  // so they are the calls whose result is handed back to the model rather than into a room.
  // That is as true of the two that write as of the four that read — a bot told its note was
  // written carries on with the turn, and one told the name it gave was outside its own
  // directory can correct itself in the same turn instead of losing it. `schedule` is the
  // same shape for the same reason: the reminder is not a room's, and the sentence saying it
  // was written is what lets a bot fix an instant it got wrong before the turn ends.
  if (call.name === 'read') {
    return look(store, context, parsed as { day?: unknown; path?: unknown });
  }
  if (call.name === 'glob') return globbed(store, context, parsed as { pattern?: unknown });
  if (call.name === 'grep') {
    return grepped(store, context, parsed as { pattern?: unknown; path?: unknown });
  }
  if (call.name === 'write') {
    return wrote(store, context, parsed as { path?: unknown; text?: unknown });
  }
  if (call.name === 'edit') {
    return edited(store, context, parsed as { path?: unknown; find?: unknown; replace?: unknown });
  }
  if (call.name === 'bash') {
    return shelled(store, context, parsed as { command?: unknown }, bash);
  }
  // Before the `say` fallthrough, deliberately: this is the one call a turn with no room can
  // make, and that turn is the one a reminder wakes. A bot that comes back to its own note
  // and wants to keep the next promise is the whole point of §12, and it would be refused by
  // a `say` that found no room to post into.
  if (call.name === 'schedule') {
    return scheduled(store, context, parsed as {
      verb?: unknown;
      when?: unknown;
      text?: unknown;
      for?: unknown;
      row?: unknown;
    });
  }

  const args = parsed as { room?: unknown; text?: unknown; mentions?: unknown };
  if (typeof args.room !== 'string' || typeof args.text !== 'string') {
    throw new Error(
      `the model called ${call.name} without a room and a text, which are the two ` +
        `arguments the tool declares: ${call.arguments}`,
    );
  }

  // §4: the room is named by the caller, never inferred — and here it is checked
  // against the room this turn is *about*. A turn is one agent's work in one room
  // (`turn.ts`), and §11.3's cap counts a bot's consecutive turns per room. A message
  // the model aimed somewhere else would be counted against no room's run, so the cap
  // that stops two bots trading turns would not see it.
  if (context.roomId === undefined) {
    throw new Error(
      `the model called ${call.name} in a turn with no room: a reminder wakes the bot ` +
        'for its own work (§12) and is not a contribution to any room, so a message has ' +
        'no room to be counted against and this runtime will not pick one',
    );
  }
  if (args.room !== context.roomId) {
    throw new Error(
      `the model called ${call.name} for room ${args.room} but this turn is about ` +
        `${context.roomId}: one turn is one agent's work in one room, and a message ` +
        'into another would be counted against no room\'s run of bot turns (§11.3)',
    );
  }

  // The text goes to `say()` as the model wrote it. This is not a place that trims,
  // reformats or drops a message — including the empty one, which `say()` refuses.
  //
  // **The names it asked to be answered by are resolved here, not stored as written.**
  // A message wakes a bot when it names that bot, replies to it or is direct
  // (`delivery.ts`), and nothing scans the text for an `@`: a model that wrote
  // `@小荷` in the body and no mention would have addressed nobody. So the names go
  // through the room's own membership, and a name that is not in the room is refused
  // rather than dropped — a mention aimed at nobody is a message the sender believed
  // was addressed.
  context.say(args.room, args.text, { ...replyOf(context), ...mentionsOf(store, args.mentions, context) });
  // Nothing to hand back: the message is the answer, and the model already knows what it
  // asked for. A turn that only spoke ends here, which is what makes loop one request.
  return undefined;
}

/**
 * `read(day)`: one day of what a note folded away, in the agent's own words.
 *
 * **The day is a name, not a path.** `archive.ts` builds the file from a `YYYY-MM-DD`
 * it has checked, so nothing a model writes in this call can reach outside the bot's own
 * archive — the surface a bot can read is the surface the runtime files for it, and there
 * is no second one.
 *
 * **Two different answers to two different problems.** A `day` argument that is not a day
 * is a call this runtime cannot read, and an unreadable call is an error (the same rule as
 * `say`'s). A day this bot simply has nothing filed for is not an error: it is an answer,
 * and it is the answer that lets the model correct itself — it is told which days do exist
 * and asks again. A throw there would end the turn over a wrong guess about a date.
 */
function look(
  store: SeekStore,
  context: TurnContext,
  args: { day?: unknown; path?: unknown },
): string {
  const agent = store.data.agents[context.agentId];
  const home = agent?.home ?? '';

  // **Two names and one tool**, because they are one idea — *open something I kept* — seen
  // from its two ends. A day is what a note folded away (`archive.ts`); a name is a file in
  // the bot's own directory, which is where its skills live since `work-v16.json`. A second
  // tool called `skill` would have been a second name for the same verb, and the standard's
  // own word for the first half of a skill is that the file is read when it is needed, not
  // that some other tool fetches it.
  const named = typeof args.path === 'string' ? args.path.trim() : '';
  if (named !== '') return openedAt(home, named);

  const days = archiveDays(home);
  const day = typeof args.day === 'string' ? args.day.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    throw new Error(
      `the model called read with day=${JSON.stringify(args.day)}, which is not a day: the ` +
        'tool takes a day as YYYY-MM-DD or the name of a file in this bot\'s own ' +
        'directory, and a name this runtime cannot read is not a day it may answer with a ' +
        `guess. The days this bot has filed are ` +
        `${days.join(', ') || 'none yet'}`,
    );
  }
  const text = readArchiveDay(home, day);
  if (text !== null) return text;
  return (
    `this bot has nothing filed for ${day}. ` +
    (days.length === 0
      ? 'Nothing has been filed at all yet: a day is written when a note folds a room\'s ' +
        'messages away, and no note has been written for it so far.'
      : `The days it has are ${days.join(', ')}.`)
  );
}

/**
 * `glob(pattern)` and `grep(pattern, path?)`: what a bot can find in the files it filed.
 *
 * **The bound is the agent's own home, and it is the bound `read` already had.** The
 * ruling hands the work agent the kernel's registry, and a file tool with the whole
 * machine behind it is a different thing from one that reads its own notes: every name
 * here is taken relative to `<home>`, and one that can leave it is refused in words so
 * the model can correct itself rather than lose the turn over it. Nothing here writes,
 * and nothing here is a surface `read` did not already open.
 *
 * **Why both, when `read` already hands back a day.** A bot that knows a number was
 * quoted but not which day has one move without these: read day after day until one of
 * them has it. `glob` answers *what is there* and `grep` answers *where this word is*,
 * which is one request where the alternative is a dozen — and each of the dozen carries
 * the whole box again.
 */

/** Where every file call is bounded: the agent's own home, read or written alike. */
function homeOf(store: SeekStore, context: TurnContext): string {
  return store.data.agents[context.agentId]?.home ?? '';
}

/**
 * The refusal a name earns when it leaves the bot's own directory, or `null` when it does not.
 *
 * A name that is absolute or that climbs is not resolved at all: the files a bot has are
 * the ones under its home, so a name reaching outside it asks about a file this bot was
 * never given, and the answer would be about somebody else's work. The same test is what
 * keeps a writing call inside, which is why the sentence is told which of the two it is
 * refusing: a bot told "nothing is readable here" after a `write` would try again with
 * another name that is just as far outside.
 */
function outsideOf(name: string, doing: 'read' | 'write' = 'read'): string | null {
  if (!name.startsWith('/') && !name.split('/').includes('..')) return null;
  const place = JSON.stringify(name);
  if (doing === 'write') {
    return (
      `this bot can only write inside its own directory, and ${place} names somewhere ` +
      'outside it. Nothing is written here but under this bot\'s own directory: ask again ' +
      'with a name relative to it, such as notes.md.'
    );
  }
  return (
    `this bot can only look inside its own directory, and ${place} names ` +
    'somewhere outside it. Nothing is readable here but the files this bot filed itself: ' +
    'ask again with a name relative to its own directory, such as archive.'
  );
}

/** The files under one directory, named relative to it, sorted, up to a bound. */
function filesUnder(home: string, limit: number): string[] {
  const found: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    if (found.length >= limit) return;
    let rows;
    try {
      rows = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const row of rows) {
      if (found.length >= limit) return;
      const name = prefix === '' ? row.name : `${prefix}/${row.name}`;
      if (row.isDirectory()) walk(join(dir, row.name), name);
      else if (row.isFile()) found.push(name);
    }
  };
  if (home !== '') walk(home, '');
  return found;
}

/** A glob pattern as a regular expression over names relative to the bot's home. */
function matcherFor(pattern: string): RegExp {
  let out = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        // `**` crosses directories, and a leading `**/` may match none of them.
        const crosses = pattern[index + 2] === '/';
        out += crosses ? '(?:.*/)?' : '.*';
        index += crosses ? 2 : 1;
      } else {
        out += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      out += '[^/]';
      continue;
    }
    out += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** What one answer may spend, in bytes — a look goes into a request carrying the whole box. */
const LOOK_ANSWER_LIMIT = 8 * 1024;

/** How many files one walk collects before it stops looking. */
const LOOK_FILES_LIMIT = 500;

/** How much of one line a match quotes. */
const GREP_LINE_CHARS = 240;

/**
 * The lines that fit, and a plain count of the ones that did not.
 *
 * A silently shortened list reads as a complete one, which is the rule `archive.ts` states
 * for a day and the reason its count goes first rather than last.
 */
function withinLimit(lines: string[], empty: string): string {
  const kept: string[] = [];
  let spent = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(line, 'utf8') + 1;
    if (kept.length > 0 && spent + size > LOOK_ANSWER_LIMIT) break;
    kept.push(line);
    spent += size;
  }
  if (kept.length === 0) return empty;
  if (kept.length === lines.length) return kept.join('\n');
  return [`showing=${kept.length} of ${lines.length}`, ...kept].join('\n');
}

function globbed(store: SeekStore, context: TurnContext, args: { pattern?: unknown }): string {
  const pattern = typeof args.pattern === 'string' ? args.pattern.trim() : '';
  if (pattern === '') {
    throw new Error(
      'the model called glob with no pattern: the tool declares one, and a glob with ' +
        'nothing to match is a request for every file this bot has',
    );
  }
  const outside = outsideOf(pattern);
  if (outside !== null) return outside;

  const home = homeOf(store, context);
  const matcher = matcherFor(pattern);
  const files = filesUnder(home, LOOK_FILES_LIMIT);
  return withinLimit(
    files.filter((name) => matcher.test(name)),
    `nothing in this bot's own directory matches ${JSON.stringify(pattern)}. ` +
      (files.length === 0
        ? "It has filed nothing yet: a file is written when a note folds a room's messages " +
          'away, and no note has been written for it so far.'
        : `What it has is ${files.join(', ')}.`),
  );
}

function grepped(
  store: SeekStore,
  context: TurnContext,
  args: { pattern?: unknown; path?: unknown },
): string {
  const source = typeof args.pattern === 'string' ? args.pattern : '';
  if (source === '') {
    throw new Error(
      'the model called grep with no pattern: the tool declares one, and a search for ' +
        "nothing answers with every line in this bot's files",
    );
  }
  let matcher: RegExp;
  try {
    matcher = new RegExp(source);
  } catch (error) {
    throw new Error(
      `the model called grep with pattern=${JSON.stringify(args.pattern)}, which is not a ` +
        `regular expression (${(error as Error).message}): the tool declares one, and a ` +
        'pattern this runtime cannot compile is not one it may answer with a guess',
    );
  }
  const where = typeof args.path === 'string' ? args.path.trim() : '';
  if (where !== '') {
    const outside = outsideOf(where);
    if (outside !== null) return outside;
  }

  const home = homeOf(store, context);
  const all = filesUnder(home, LOOK_FILES_LIMIT);
  const dir = where.replace(/\/+$/, '');
  const searched =
    where === '' ? all : all.filter((name) => name === dir || name.startsWith(`${dir}/`));

  const matches: string[] = [];
  for (const name of searched) {
    let text: string;
    try {
      text = readFileSync(join(home, name), 'utf8');
    } catch {
      continue;
    }
    const rows = text.split('\n');
    for (let index = 0; index < rows.length; index += 1) {
      if (rows[index].trim() === '') continue;
      // **What is searched is what is shown, and what is shown is what `read` shows.** The
      // line is the one a reader of this file is handed (`archivedLine`), not the row the
      // file stores. Searching the stored row would match the field names every archived
      // row carries — `at`, `room`, `sender` and `text` are in all of them — and would then
      // quote back a line that does not contain the word that found it, which reads as a
      // search answering something else.
      const line = lineOf(rows[index]);
      if (!matcher.test(line)) continue;
      const cut = line.length <= GREP_LINE_CHARS ? line : `${line.slice(0, GREP_LINE_CHARS)}…`;
      matches.push(`${name}:${index + 1}: ${cut}`);
    }
  }

  const place = where === '' ? "this bot's own directory" : where;
  return withinLimit(
    matches,
    `nothing in ${place} matches ${JSON.stringify(source)}` +
      (searched.length === 0 ? ': there is no file there.' : '.'),
  );
}

/**
 * One file in the bot's own directory, as it stands.
 *
 * **As it stands, rather than rendered.** A day comes back as transcript lines because the
 * archive is the kernel's own file and `readArchiveDay` is its one reader; a file the bot
 * or the person filed — a `SKILL.md`, a note it wrote — is theirs, and this runtime does
 * not decide what may be in it. Rendering it would be this reader inventing a shape for a
 * format it was handed.
 *
 * **The bound is checked before anything is opened** (`outsideOf`), so no call reaches past
 * the home: an absolute name or one that climbs is refused in words the model can act on,
 * not answered about somebody else's file.
 *
 * A name that is not there is answered with what is, because the mistake worth recovering
 * from is a near miss — `skills/pdf-tools` for `skills/pdf-tools/SKILL.md` — and a model
 * told only that it was wrong has to guess twice.
 */
function openedAt(home: string, name: string): string {
  const outside = outsideOf(name);
  if (outside !== null) return outside;
  if (home === '') {
    throw new Error(
      'this bot has no directory on this machine, so there is no file here for it to open: ' +
        "its home is what the roster row names, and every file call is bounded by it",
    );
  }

  let text: string;
  try {
    text = readFileSync(join(home, name), 'utf8');
  } catch {
    const files = filesUnder(home, LOOK_FILES_LIMIT);
    return (
      `this bot has no file called ${JSON.stringify(name)}. ` +
      (files.length === 0
        ? 'Its directory is empty.'
        : `What it has is ${withinLimit(files, 'nothing')}.`)
    );
  }

  // A file and not a list, so the cut is at a byte count and says so rather than dividing
  // entries: what a `SKILL.md` is worth reading for may be anywhere in it, and `slice` on
  // the string cannot exceed the count it is given because a character is at least a byte.
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= LOOK_ANSWER_LIMIT) return text;
  return (
    `[${bytes} bytes, of which the first ${LOOK_ANSWER_LIMIT} are here: a look goes into a ` +
    `request that carries the whole box]\n` +
    text.slice(0, LOOK_ANSWER_LIMIT)
  );
}

/**
 * A row of a file under the bot's home, as the line this reader hands back.
 *
 * The archive's rows are entries and are rendered by `archivedLine`, which is what makes a
 * word `grep` found and a day `read` handed back describe the same facts the same way. A
 * file that is not the archive's is quoted as it stands rather than dropped: the home is the
 * bot's own directory, this reader does not decide what may be filed in it, and a lookup
 * that answered nothing about a file that is there would be wrong about it.
 */
function lineOf(row: string): string {
  try {
    return archivedLine(row);
  } catch {
    return row;
  }
}

/** The name a writing call gave, once it is known to be one this bot may write. */
function writableName(args: { path?: unknown }, home: string): string {
  const name = typeof args.path === 'string' ? args.path.trim() : '';
  if (name === '') {
    throw new Error(
      'the model called a writing tool with no path: the tool declares one, and a write ' +
        'with nothing to name is a request to choose a file on the model\'s behalf',
    );
  }
  if (name.endsWith('/')) {
    throw new Error(
      `the model named ${JSON.stringify(args.path)}, which is a directory rather than a ` +
        'file: both writing tools take the name of one file to write or change',
    );
  }
  if (home === '') {
    throw new Error(
      'this bot has no directory on this machine, so there is nowhere for it to write: ' +
        'its home is what the roster row names, and every file call is bounded by it',
    );
  }
  return name;
}

/**
 * `write(path, text)`: keep something in the bot's own directory.
 *
 * **The home is the whole of the surface.** The name is checked by `outsideOf` and refused
 * in words before a byte is written, so nothing here can reach the machine outside the
 * directory the bot was given — and the refusal is an answer rather than a throw, because
 * a model that named the wrong place can name the right one in the same turn.
 *
 * **The archive lives under the same home, and this call is not fenced off it.** That is
 * deliberate: the ruling bounds a bot's file tools by its own directory and says nothing
 * about one part of it being the runtime's. A bot that overwrites its own archive damages
 * its own working record and nobody else's, and a fence here would be a rule invented in
 * code — which is the one thing `CONTRIBUTING.md` says has to be undone later.
 */
function wrote(store: SeekStore, context: TurnContext, args: { path?: unknown; text?: unknown }): string {
  const home = homeOf(store, context);
  const name = writableName(args, home);
  const outside = outsideOf(name, 'write');
  if (outside !== null) return outside;

  const text = args.text;
  if (typeof text !== 'string') {
    throw new Error(
      `the model called write on ${JSON.stringify(name)} without a text: the tool declares ` +
        'the whole file, and a write that names none would empty a file the model never ' +
        'said it wanted emptied',
    );
  }

  const file = join(home, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
  const bytes = Buffer.byteLength(text, 'utf8');
  // The trailing newline ends the last line rather than starting an empty one, so a file
  // of one line is reported as one: a model told "2 lines" about a single line of text
  // would go and read it back to find out what the second one was.
  const lines = text === '' ? 0 : text.replace(/\n$/, '').split('\n').length;
  return `wrote ${name}: ${bytes} bytes, ${lines} ${lines === 1 ? 'line' : 'lines'}.`;
}

/**
 * `edit(path, find, replace)`: change part of a note instead of writing it again.
 *
 * **The text has to occur once.** A replacement that matched twice would change a part of
 * the file the model did not name, and there is no reading of "replace this" that means
 * "replace both of them" — so a `find` occurring more than once changes nothing and says
 * how many it found, which is a correction the model can make in the same turn. This is
 * the same shape as the day `read` cannot answer with a guess: what the caller got wrong
 * is answered rather than thrown, and what it got wrong about the *arguments* is a throw.
 */
function edited(
  store: SeekStore,
  context: TurnContext,
  args: { path?: unknown; find?: unknown; replace?: unknown },
): string {
  const home = homeOf(store, context);
  const name = writableName(args, home);
  const outside = outsideOf(name, 'write');
  if (outside !== null) return outside;

  if (typeof args.find !== 'string' || typeof args.replace !== 'string') {
    throw new Error(
      `the model called edit on ${JSON.stringify(name)} without a find and a replace, which ` +
        'are the two arguments the tool declares: a change that names neither the old text ' +
        'nor the new one is not a change this runtime may guess at',
    );
  }
  if (args.find === '') {
    throw new Error(
      'the model called edit with an empty find: an empty text matches everywhere, and ' +
        'replacing it would insert the new words between every character of the file',
    );
  }

  let whole: string;
  try {
    whole = readFileSync(join(home, name), 'utf8');
  } catch {
    return (
      `this bot has no file ${JSON.stringify(name)} to change. Use write to put one there, ` +
      'or glob to see what it already has.'
    );
  }

  const parts = whole.split(args.find);
  const found = parts.length - 1;
  if (found === 0) {
    return (
      `nothing in ${JSON.stringify(name)} is ${JSON.stringify(args.find)}, so nothing was ` +
        'changed. Name the text as it stands in the file, or use write to replace the whole ' +
        'of it.'
    );
  }
  if (found > 1) {
    return (
      `${JSON.stringify(args.find)} occurs ${found} times in ${JSON.stringify(name)}, so ` +
        'nothing was changed: an edit names the one place it means. Give more of the words ' +
        'around it until only one line has them.'
    );
  }

  const next = parts.join(args.replace);
  writeFileSync(join(home, name), next, 'utf8');
  return (
    `edited ${name}: replaced 1 occurrence of ${JSON.stringify(args.find)} with ` +
    `${JSON.stringify(args.replace)}. It is now ${Buffer.byteLength(next, 'utf8')} bytes.`
  );
}
/**
 * `bash(command)`: run one command, in a shell the kernel keeps inside this bot's directory.
 *
 * **The one tool whose bound is not a name check.** Every other call here takes a path and is
 * refused when the path leaves the bot's directory; a shell names no path, so the bound is
 * `sandbox.ts` — writes only under the bot's own directory and a private scratch, no
 * network, and no reading of the person's home outside it. That file states the rulings each
 * denial serves, and what the fence does when the machine has none is a refusal.
 *
 * **The answer is the command's own words, both streams, with its exit status.** A shell is
 * not a lookup that can be summarised: a model told "it worked" learns nothing it can act on,
 * and one told the exit status and the output can decide whether to try again. Both are cut
 * at `BASH_OUTPUT_LIMIT` and the cut is said out loud, because the box is re-sent with every
 * look and an unbounded answer is the same long answer paid for on every round after it.
 *
 * **A command that ran and failed is not an error.** Non-zero exits are how a shell reports
 * facts — `grep` finding nothing, `test -f` answering no — so this returns them as text. What
 * does throw is a call this runtime cannot read: no command, or a command that is not a
 * string, which is the same rule `say` and `read` are held to.
 */
async function shelled(
  store: SeekStore,
  context: TurnContext,
  args: { command?: unknown },
  bash: FenceRunner,
): Promise<string> {
  const command = typeof args.command === 'string' ? args.command.trim() : '';
  if (command === '') {
    throw new Error(
      `the model called bash with command=${JSON.stringify(args.command)}, which is not a ` +
        'command: the tool declares one string, and a shell started with nothing to run is ' +
        'a call this runtime cannot read',
    );
  }

  const places = placesFor(homeOf(store, context));
  const result: FenceResult = await bash({
    ...places,
    command,
    timeoutMs: BASH_TIMEOUT_MS,
    outputLimit: BASH_OUTPUT_LIMIT,
  });

  // No fence, no command: the machine's own answer is the whole of what there is to say, and
  // dressing it as an exit status would tell the model its command ran and failed.
  if (result.refused === true) return result.output;

  const how = result.timedOut
    ? `the command was still running after ${Math.round(BASH_TIMEOUT_MS / 1000)} s, so it ` +
      'was killed. What it had printed by then is below.'
    : result.code === 0
      ? 'the command exited 0.'
      : `the command exited ${result.code === null ? 'on a signal' : result.code}.`;
  const body = result.output.trim() === '' ? '(it printed nothing.)' : result.output.trimEnd();
  return `${how}${result.cut ? ' The output was cut at the length one turn may read.' : ''}\n\n${body}`;
}

/**
 * `schedule(verb, …)`: the one table, reached from inside a turn.
 *
 * §12's tool, whole: one table, three verbs, and nothing else. It answers with words like
 * every call that is not `say`, and for the reason above — a bot told that the instant it
 * wrote is not an instant can correct it before the turn ends, and one told which row it
 * dropped does not ask again next time.
 *
 * **A reminder is not a message.** Nothing here writes to a room, and `add` answers with the
 * row rather than a delivery, because the delivery is tomorrow's: the row sits in the table
 * until the comparator reaches it, and then it becomes one entry in one bot's inbox.
 *
 * **The turn may be one with no room**, and that is the interesting case rather than an edge:
 * a reminder wakes its bot with no room to answer in (§12, and the `roomId === undefined`
 * refusal in `say` above). Keeping the next promise from such a turn is exactly what this
 * tool is for, so nothing in this function reads `context.roomId`.
 *
 * **`for` is resolved here rather than written through.** `addRow` takes a bot's id, and a
 * model knows the bots here by the names `entryOf` hands it, so a name is looked up among the
 * bots that are still here and an unknown one is refused. Dropping it silently would leave a
 * reminder that nobody will ever read, written by an author who believes they left it — the
 * same failure `mentionsOf` refuses for a mention.
 */
function scheduled(
  store: SeekStore,
  context: TurnContext,
  args: { verb?: unknown; when?: unknown; text?: unknown; for?: unknown; row?: unknown },
): string {
  const verb = typeof args.verb === 'string' ? args.verb.trim() : '';

  if (verb === 'list') {
    const table = context.schedule.list();
    if (table.length === 0) {
      return 'the table is empty: nothing is scheduled, by you or by anyone else here.';
    }
    // Unfiltered and said out loud. §12 makes this one shared calendar rather than a private
    // one, so a bot seeing another bot's plans is the design and not a leak — and a row for
    // someone else that read as its own would be worse than either.
    return (
      `the table, in the order the rows were written — ${table.length} of them, and it is one ` +
      `shared calendar, so not all of these are yours:\n${table.map((row) => rowLine(store, row)).join('\n')}`
    );
  }

  if (verb === 'add') {
    const when = typeof args.when === 'string' ? args.when.trim() : '';
    const text = typeof args.text === 'string' ? args.text : '';
    if (when === '') {
      throw new Error(
        `the model called schedule add with when=${JSON.stringify(args.when)}, which names no ` +
          'instant: a reminder is due at a moment, written as an ISO 8601 stamp such as ' +
          '2026-11-03T09:00:00.000Z, and one with no moment would never arrive',
      );
    }
    if (text === '') {
      throw new Error(
        'the model called schedule add with no text: a reminder that says nothing is not one, ' +
          'because what is delivered later is these words and nothing else',
      );
    }
    const row = context.schedule.add(
      when,
      text,
      args.for === undefined ? undefined : { forBot: botNamed(store, args.for) },
    );
    return (
      `added one reminder for ${botNameOf(store, row.bot_id)}, due ${row.when}: ` +
      `${JSON.stringify(row.text)}. The text arrives in that bot's own inbox at that instant, ` +
      `verbatim, and no room sees it. Its id is ${row.id}, if you want to drop it before then.`
    );
  }

  if (verb === 'cancel') {
    const id = typeof args.row === 'string' ? args.row.trim() : '';
    if (id === '') {
      throw new Error(
        `the model called schedule cancel with row=${JSON.stringify(args.row)}, which names no ` +
          'row: list answers with the ids, and cancel drops one of those',
      );
    }
    const row = context.schedule.cancel(id);
    return (
      `cancelled ${row.id}: it was due ${row.when} for ${botNameOf(store, row.bot_id)} and it ` +
      'will not arrive. The row stays on the record as cancelled rather than disappearing, ' +
      'because "I had planned this and dropped it" is worth being able to read back.'
    );
  }

  throw new Error(
    `the model called schedule with verb ${JSON.stringify(args.verb)}, and the tool declares ` +
      'three: list shows the table, add leaves a reminder for an instant, cancel drops one ' +
      'that has not come due. There is no fourth verb — no run now, no repeat, no priority',
  );
}

/** One row, as `list` hands the table over: who it is for, when, and what it will say. */
function rowLine(store: SeekStore, row: ScheduleRow): string {
  const state = row.fired_at === undefined ? row.state : `${row.state} at ${row.fired_at}`;
  return `- ${row.id} | ${row.when} | ${state} | for ${botNameOf(store, row.bot_id)} | ${JSON.stringify(row.text)}`;
}

/** A bot's name, or its id when the record no longer holds one. */
function botNameOf(store: SeekStore, botId: Id): string {
  return store.principal(botId)?.name ?? botId;
}

/**
 * The bot a reminder is being left for, from the name the model wrote.
 *
 * A deleted bot is not a candidate even though `addRow` would accept its id: nothing reads a
 * deleted bot's inbox, so a row for one would never arrive and would still look scheduled.
 */
function botNamed(store: SeekStore, value: unknown): Id {
  const wanted = typeof value === 'string' ? value.trim() : '';
  if (wanted === '') {
    throw new Error(
      `the model called schedule add with for=${JSON.stringify(value)}, which names no bot: ` +
        'leave the argument out to leave the reminder for yourself, or name one of the bots here',
    );
  }
  const here = Object.values(store.data.bots).filter((bot) => bot.deleted_at === undefined);
  const found = here.find((bot) => bot.name === wanted) ?? here.find((bot) => bot.id === wanted);
  if (!found) {
    throw new Error(
      `no bot here is named ${JSON.stringify(wanted)}, and a reminder left for nobody would ` +
        `never arrive: the bots here are ${here.map((bot) => `'${bot.name}'`).join(', ')}. ` +
        'Leave the argument out to leave it for yourself',
    );
  }
  return found.id;
}

/**
 * The message this turn answers, when it answers one.
 *
 * A turn woken by one entry is answering that entry, and saying so is what makes a
 * reply a reply: a message that names its root is the shape §11.4's "replies to one of
 * its messages" is decided on, and a bot that answers a question without linking it
 * reads as a non sequitur to everyone else in the room. A turn woken by several
 * entries answers none of them in particular, and a turn woken by a reminder answers
 * nothing at all — so this is the root only when exactly one message woke the turn.
 */
function replyOf(context: TurnContext): { replyTo: Id } | undefined {
  const woken = context.entries.filter((entry) => entry.message_id !== undefined);
  if (woken.length !== 1 || context.entries.length !== 1) return undefined;
  const rootId = woken[0].message_id;
  return rootId === undefined ? undefined : { replyTo: rootId };
}

/**
 * The pictures this turn's transcript is about, as parts for its one user message.
 *
 * **This is the half `work-v6` could only describe.** A room's pictures reach the box
 * (`box.ts`, `BoxMedia`) and, from here, reach the model as images — the sentence the
 * artifact writes over each such line is now an account of a picture that arrives rather
 * than a note that one did not. The list is the box's own, in the box's order, so it lines
 * up with the entry lines that carry `{picture}` one for one.
 *
 * **Taken from the box only when the box is what was read.** `valuesOf` answers from the
 * box's entries, and falls back to the waking entries for a reminder or for entries the
 * record no longer holds; those wakings never came with a media list, so this hands over
 * nothing rather than a picture the transcript no longer has a line for.
 *
 * **Which of them travel is not decided here.** A picture is only in a request if its
 * bytes were read and if the request could hold them, and both of those live in
 * `messagesWithPictures` — the one layer that has the bytes.
 */
function picturesOf(context: TurnContext): TurnPart[] {
  const box = context.box;
  if (box === undefined || box.entries.length === 0) return [];
  return box.media.map((picture) => ({
    type: 'picture',
    picture: { key: picture.key, mime: picture.mime },
  }));
}

/**
 * What this turn's parts are filled from, read off the store at the moment it runs.
 *
 * **What the model reads is the box, not the wake** (`docs/host-rulings.md`: "The work
 * agent is handed the whole box"). A turn woken by one message in a room that has been
 * talking for an hour is asked to continue that conversation, so the note and every
 * observation since it are rendered here, oldest first. The waking entries are a
 * fallback for the one shape with no box — a reminder, which is in no room (§12) — and
 * for a record that no longer holds the entries it was handed, which is the erased or
 * the never-stored: what woke the turn is then all there is to read, and it is still
 * read rather than answered from nothing.
 */
function valuesOf(store: SeekStore, context: TurnContext): WorkValues {
  const bot = context.identity.bot;
  const box = context.box;
  const readable =
    box !== undefined && box.entries.length > 0 ? box.entries : context.entries;
  // **The box's fifth part** (`box.ts`), and the reason it exists: a turn handed two ISO
  // stamps and no clock can compare their digits but not their distance, so it could not
  // tell an answer to something said ten minutes ago from one said ten days ago — §7's
  // "No sense of time". Absent when the caller handed a box without one, and then both
  // facts leave the prompt rather than quoting a duration nothing measured.
  const elapsed = box?.elapsed;
  return {
    bot: bot.name,
    description: bot.description ?? '',
    position: bot.position ?? '',
    personality: bot.personality ?? '',
    gender: bot.gender ?? '',
    room: context.roomId ?? '',
    roster: rosterOf(context.identity),
    others: othersOf(store, context, bot.id),
    turns: context.roomId === undefined ? undefined : turnsSincePerson(store, context.roomId),
    silence: elapsed === undefined ? undefined : silenceOf(elapsed, context.roomId),
    summary: box?.summary ?? '',
    archive: archivePlaceOf(store.data.agents[context.agentId]?.home ?? ''),
    // **Read off the disk every turn, and absent when there is nothing there.** A skill is
    // a file somebody filed, so the scan is the only reader it has and no row in the store
    // remembers it — `skills.ts` states why a second copy would be the defect
    // `data-model.md` rule 17 forbids. `undefined` when the home holds none, which is what
    // makes the part leave the prompt rather than head an empty list.
    skills: skillLinesOf(scanSkills(homeOf(store, context))),
    entries: readable.map((entry) => entryOf(store, bot.name, entry, elapsed?.now)),
  };
}

/**
 * The roster as one line per agent, serialised rather than phrased.
 *
 * `identity.ts` states the rule this follows: an agent is told the **facts** — role,
 * tools, home, and which row is itself — and "any prose on top of them belongs to the
 * prompt artifact". So this writes a machine shape and no sentence, and the words
 * around it live in `work-v1.json`. That is also what keeps it from drifting: a field
 * added to `SiblingAgent` shows up here or is deliberately left out, rather than being
 * lost in a sentence nobody re-reads.
 */
function rosterOf(identity: AgentIdentity): string {
  return identity.roster
    .map(
      (own) =>
        `- role=${own.role} tools=${own.tools.join(',') || 'none'} ` +
        `home=${own.home} self=${own.self}`,
    )
    .join('\n');
}

/**
 * The other bots in this room, by name — the same list the judgement is given.
 *
 * `watch.ts` states why that line is load-bearing on its side: without it four bots read
 * one name as addressed to each of them. Here it answers a different question — *who can
 * I ask* — and a room where the bot is alone contributes nothing, so the part that quotes
 * it leaves the prompt rather than saying "the other bots in this room: ".
 */
/**
 * How long this room has been talking without the person, once it is worth saying.
 *
 * **A meeting ends by the clock, not by the topic running out.** Measured: a room of four
 * with a real question settled its plan in the first ten messages and then spent fifteen
 * more agreeing on the same three things — nobody was tired, because nothing in the prompt
 * said the room had been at it for a while. The count is the room's own record
 * (`chain.ts`), not a count of this turn's box: a note may have folded earlier messages
 * away, and the record still knows how long the run has been.
 *
 * Absent below the mark, because a room that has just started is not a room to be told to
 * wrap up. The number is the whole fact; what it means for the turn is the artifact's.
 */
const ROOM_HAS_BEEN_TALKING = 8;

function turnsSincePerson(store: SeekStore, roomId: Id): string | undefined {
  const turns = agentTurnsIn(store, roomId);
  return turns < ROOM_HAS_BEEN_TALKING ? undefined : String(turns);
}

function othersOf(store: SeekStore, context: TurnContext, botId: Id): string {
  if (context.roomId === undefined) return '';
  return store
    .botsIn(context.roomId)
    .filter((bot) => bot.id !== botId)
    .map((bot) => {
      const name = bot.name === '' ? bot.id : bot.name;
      // What each of them does, when the card says: a bot that is asked to name
      // somebody has to be able to tell which somebody, and a list of bare names makes
      // "@小荷, you take the database" as likely as the reverse. The position is the
      // card's own field and nothing is added to it.
      const position = (bot.position ?? '').trim();
      return position === '' ? name : `${name} (${position})`;
    })
    .join(', ');
}

/**
 * The rooms a note is being written from, named and once each.
 *
 * A note is the bot's (`box.ts`), so the delta it folds may hold several rooms: the
 * header says which rather than pretending the batch came from one. A reminder is in no
 * room and adds nothing to the list.
 */
function roomsOfNote(store: SeekStore, delta: Observation[]): string {
  const names: string[] = [];
  for (const entry of delta) {
    if (entry.room_id === undefined) continue;
    const name = roomNameOf(store, entry.room_id);
    if (!names.includes(name)) names.push(name);
  }
  return names.join(', ');
}

/** How the store names a room: the name somebody gave it, or its id when nobody did. */
function roomNameOf(store: SeekStore, roomId: Id): string {
  const name = store.data.rooms[roomId]?.name?.trim() ?? '';
  return name === '' ? roomId : name;
}


/**
 * The names a `say` call asked to be answered by, resolved against this room.
 *
 * Three refusals, and each stands for a way the mention would otherwise be a lie:
 *
 * - **Not a list of names.** The schema says an array of strings; anything else is a
 *   call the runtime cannot read, and `run()`'s rule is that an unreadable call is an
 *   error rather than a shrug dressed as a quiet turn.
 * - **A turn with no room.** A reminder wakes a bot for its own work (§12); a mention
 *   names people in a room, so there is nothing to resolve against.
 * - **A name nobody here has.** Dropping it would post a message its sender believed was
 *   addressed to someone; the room's own names are listed in the refusal, because the
 *   fix is one word and the model can only make it if it is told which words exist.
 *
 * A leading `@` is stripped first: the answer is a name, and a model that formats it the
 * way the room reads (`@小荷`) meant the same person.
 */
function mentionsOf(
  store: SeekStore,
  raw: unknown,
  context: TurnContext,
): { mentions: { id: Id; name: string }[] } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error(
      `the model called say with mentions=${JSON.stringify(raw)}, which is not a list of ` +
        'names: the tool declares an array of the names in this room',
    );
  }
  if (context.roomId === undefined) {
    throw new Error(
      'the model named who should answer in a turn with no room: a mention resolves ' +
        'against the members of the room the message goes into, and this turn has none',
    );
  }
  const members = store
    .membershipsOf(context.roomId)
    .map((membership) => membership.principal_id)
    .map((id) => ({ id, name: nameOf(store, id) }));
  const out: { id: Id; name: string }[] = [];
  for (const one of raw) {
    const asked = typeof one === 'string' ? one.replace(/^@+/, '').trim() : '';
    const member = members.find((who) => who.name === asked || who.id === asked);
    if (member === undefined) {
      throw new Error(
        `the model named ${JSON.stringify(one)} in a say call and nobody by that name is in ` +
          `this room: a mention is who the message is addressed to, so an unmatched name ` +
          `would be a message aimed at nobody. The names here are ` +
          `${members.map((who) => who.name).join(', ')}`,
      );
    }
    if (!out.some((who) => who.id === member.id)) out.push(member);
  }
  return { mentions: out };
}

/** How the store names one principal: its own name, or its id when nobody named it. */
function nameOf(store: SeekStore, id: Id): string {
  const bot = store.data.bots[id];
  if (bot) return bot.name === '' ? bot.id : bot.name;
  const person = store.data.principals[id];
  if (person) return person.name === '' ? person.id : person.name;
  return id;
}

/**
 * One entry as `{sender, text, at}`.
 *
 * A reminder has no message behind it, and its `text` is the note itself, written by
 * the bot to its future self (§12) — so the sender is the bot, and the text is
 * delivered **verbatim**, which is the whole of what makes a reminder a note rather
 * than a fresh instruction.
 *
 * An entry that names a message reads the body off the stored message rather than
 * copying it onto the entry, which is `watch.ts`'s rule for the same reason: a verdict
 * is the only thing stage 1 writes, and the record keeps one copy of what was said. A
 * sender with no principal row is named by its own id, which is what a client shows for
 * a stranger; a message that is no longer there contributes an empty line, exactly as
 * the watch half treats a missing body.
 *
 * `at` is the entry's own `delivered_at`, and it is the one fact here that does not
 * come off the message: the entry is stamped when it reaches this bot, so a reminder,
 * a message and a message whose body has been erased all carry the time they arrived
 * even when nothing else about them survives.
 *
 * `age` is the second half of that fact, and it is the question this comment used to
 * leave open. A stamp is something a model can read and not subtract, so the box
 * measures the distance when it is assembled (`box.ts`, `BoxElapsed`) and this hands the
 * duration over as a compact `7m` / `4h` / `3d`; the sentence around it is the
 * artifact's (`work-v14`). `''` when the caller's box carried no clock reading, so a
 * caller that measured nothing says nothing rather than "just now".
 */
function entryOf(
  store: SeekStore,
  botName: string,
  entry: HandedEntry,
  now?: string,
): { sender: string; text: string; at: string; picture: boolean; room: string; age: string } {
  const at = entry.delivered_at;
  const age = ageWords(now === undefined ? undefined : secondsBetween(now, at));
  // **Which room the line came from, because one box holds several now** (`box.ts`).
  // The design asks for it in as many words — an observation carries *"its room, who
  // spoke, when and what was said"* — and a line with no room in it is a line the
  // reader cannot place once the bot works in more than one. `''` for a reminder,
  // which is in no room, so the artifact's suffix says nothing rather than naming one.
  const room = entry.room_id === undefined ? '' : roomNameOf(store, entry.room_id);
  const messageId = entry.message_id;
  if (messageId === undefined) {
    return { sender: botName, text: entry.text ?? '', at, picture: false, room, age };
  }

  const message =
    entry.room_id === undefined
      ? undefined
      : store.messagesOf(entry.room_id).find((own) => own.id === messageId);
  if (!message) return { sender: '', text: '', at, picture: false, room, age };
  return {
    sender: store.principal(message.sender_id)?.name ?? message.sender_id,
    text: message.text,
    at,
    room,
    // The one fact about a message that has no text of its own. A picture is carried
    // as `Message.media` (`types.ts`), which `box.ts` hands to the judgement and which
    // the half that answers was never told about: measured on the request body before
    // `work-v6`, a message containing only a picture reached the prompt as `me:` and
    // could be told apart from an empty message by nothing at all. The words for it
    // are the artifact's `pictureLine` — this is the fact, not the sentence.
    picture: message.media !== undefined,
    age,
  };
}

/**
 * A duration as the artifact can quote it: `0s`, `42s`, `7m`, `4h`, `3d`.
 *
 * Coarse on purpose, and rounded down. A turn is told roughly how stale something is,
 * not to the second: `7m` is a fact it can act on, while `437.2 seconds` invites an
 * arithmetic the half that answers was never asked to do. `''` for a duration nothing
 * measured, which is the caller that handed a box with no clock reading.
 */
function ageWords(seconds: number | undefined): string {
  if (seconds === undefined) return '';
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

/**
 * How long ago this bot last spoke in the turn's own room, as `{silence}` is filled.
 *
 * `undefined` when the turn has no room (a reminder) or when the bot has never spoken
 * there: the part that quotes it is then skipped, because a bot with no last word has
 * nothing to be told about it — `0s` would say it spoke a moment ago in a room it has
 * never opened its mouth in.
 */
function silenceOf(elapsed: BoxElapsed, roomId: Id | undefined): string | undefined {
  if (roomId === undefined) return undefined;
  const spoke = elapsed.spoke.find((one) => one.roomId === roomId);
  return spoke === undefined ? undefined : ageWords(spoke.seconds);
}

/**
 * The other thing the half that writes writes: the room's note.
 *
 * `compact.ts` owns *when* a delta has outgrown itself and how the note and its
 * consumed-to point land together; this is the writer it hands in (`Summarise`), bound
 * to the same server and the same bot as the turns, because `docs/host-rulings.md`
 * settles that only the half that can write keeps the box. The judgement reads the
 * note and never writes one.
 *
 * **No tool is offered.** A turn is offered `say` because a room is reached no other
 * way; the note is reached no other way either — it is a return value, not a call. A
 * model handed the turn's tool here would answer a note with `say`, and the note would
 * be a message.
 *
 * **An empty answer throws rather than becoming an empty note.** `Compactor` turns
 * a throw into "this compaction did not run" and waits for the delta to grow before
 * trying again, which is the honest outcome: a note of nothing would consume the delta
 * and leave the later self with less than it had.
 */
export function digestOver(
  store: SeekStore,
  botId: Id,
  server: LlamaServer,
  options: { prompt?: CompactArtifact } = {},
): Summarise {
  const artifact = options.prompt ?? loadCompactArtifact();
  return async (input: SummariseInput): Promise<string> => {
    const botName = store.data.bots[botId]?.name ?? botId;
    const assembled = assembleCompactPrompt(artifact, {
      bot: botName,
      room: roomsOfNote(store, input.delta),
      ...(input.previous === undefined ? {} : { previous: input.previous.body }),
      entries: input.delta.map((entry) => entryOf(store, botName, entry)),
    });

    const answer = await chatTurn(server, [
      { role: 'system', content: assembled.system },
      { role: 'user', content: assembled.rest },
    ]);

    const body = answer.content.trim();
    if (body === '') {
      throw new Error(
        `the note for ${botName} came back empty: a note of nothing would ` +
          `consume ${input.delta.length} observations and leave the bot knowing less than ` +
          'before it wrote one',
      );
    }
    return body;
  };
}
