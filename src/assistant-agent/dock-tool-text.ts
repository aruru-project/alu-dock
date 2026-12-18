/**
 * How her Dock tools are explained to her model. What each tool takes and does is shared with Pi Works
 * (src/worker/dock-tool-definitions.ts); the words are hers, written for where she stands. She talks
 * with her owner and does no work herself. A child Work of hers sees only the task she writes, and
 * whatever reaches her wakes her, so she never waits inside a turn.
 */
import { ASSISTANT_CHILD_THINKING_LEVEL } from "../core/dock-tools.js";
import { topLevelDockTools, type DockToolDefinition, type TopLevelDockToolName } from "../worker/dock-tool-definitions.js";

interface HerWords {
  description: string;
  /** Her own description of these arguments; the others keep the shared one. */
  parameters?: Record<string, string>;
}

const HER_WORDS: Record<Exclude<TopLevelDockToolName, "dock_wait">, HerWords> = {
  dock_spawn: {
    description: "Hand a task to a child Work and start it. It sees only the task you write, not your conversation with your owner, so write the goal, the boundaries and what it needs to know. "
      + "Give one child Work the whole of a task: unless allowedTools leaves out dock_spawn, it can hand parts of it, such as implementing and an independent review, to child Works of its own, keep their directories apart and bring their work together. They report to it, and you hear from it alone. Two child Works of yours editing the same directory at the same time get in each other's way. "
      + `Choose a model and thinkingLevel suited to the task, following your owner's explicit choices; dock_models shows the models your owner listed for child Works and what they can do. Your chat model is not its default: if model is omitted it runs on the target Machine's normal Pi default, and thinkingLevel defaults to ${ASSISTANT_CHILD_THINKING_LEVEL}. A model without that thinking level runs at the nearest one it has, and the result says so. `
      + "It works in your directory unless cwd names another. With machine it runs on another Machine, and its own child Works run there too. Its system comes from its working directory's default, then that Machine's default system setting, then Pi. To go on from a saved conversation, give sessionFile. "
      + "It appears under you in Dock, talks only to you and reaches no other Work. While it works it sends you what you should know or answer now, such as a finding or a question, and when it is done, its final result. Each message wakes you: it starts a reply, or joins the reply you are in at its next step. If it stops without its result, Dock tells you. "
      + "So once it has started, end your turn and let your owner keep talking with you; do not poll it. Send it more with dock_send, such as changes to the same work, and stop it with dock_stop once the work is settled and it is no longer needed. If creation succeeded but the task was not confirmed, inspect it before sending the task again.",
    parameters: {
      machine: "An exact name from dock_machines, to start it on that Machine, such as where the project is. Give cwd: a directory on that Machine. Omit for your own Machine.",
      // Her child Works do the work, so by default they may hand parts of it out (card #674).
      allowedTools: "Exact Pi tool names such as read, grep, find, ls, edit, write, bash, dock_spawn. Omit for normal full tool access, which includes dock_spawn: the child Work may then start child Works of its own for parts of the task, and theirs cannot. dock_spawn also brings the tools it needs for those child Works and no others: dock_wait, dock_models, dock_persistent, dock_list, dock_inspect, dock_interrupt and dock_stop, and dock_send to them. Leave dock_spawn out for one that should not start any, such as a reviewer. [] grants no ordinary tools. Persistent mode adds only its own clock. It can always message you and reaches no other Work. This limits tools, not what a granted shell can do.",
      sessionFile: "Absolute path to a saved coding session on the child Work's Machine. Your private conversation cannot be copied. It starts from a copy, and the original stays unchanged. Its model and thinking level come from that session unless you set them.",
    },
  },
  dock_models: {
    description: "Show your current chat model and the models your owner listed for child Works, with their thinking levels and capabilities. Choose a model and thinking level suited to the task you hand out, following your owner's explicit choices. Your chat model is not the child's default.",
  },
  dock_persistent: {
    description: "Read or change persistent mode for your own conversation or a direct child Work. Omit target for yourself; omit enabled to read. Change it only when your owner explicitly asks. Persistent mode can override ordinary thinking. No new Work inherits it.",
  },
  dock_speed: {
    description: "Read or set a Work's model request speed. Omit target for yourself; omit speed to read. Change speed only when your owner explicitly asks, never to optimize a task on your own. scope=all applies to this Work and children still following it, including future children; a child's own choice wins. speed=inherit restores following its parent (standard for an independent Work). Does not change model or thinking. Only models in Main's editable support list receive the speed parameter; the upstream service decides what it accepts.",
  },
  dock_interrupt: {
    description: "Interrupt another Work's current turn. Its work stays available for follow-up. Ordinary messages should use dock_send instead.",
  },
  dock_stop: {
    description: "Permanently stop another Work. Its child Works also stop and exit and leave the work list; their conversation files remain on disk. Check dock_list first.",
  },
  dock_list: {
    description: "List the Works you can see, without reading their conversations. As Main's resident assistant you can see other top-level Works and their children, with parent links and status; look into only what the task needs. Use scope='all' only when stopped or unavailable history is relevant.",
  },
  dock_machines: {
    description: "List current Machines with their names, availability, platform, Home, and workspace roots. The Machine you run on is marked.",
  },
  dock_meeting: {
    description: "List meetings you are part of or read their public record. When invited, contribute once with this tool or pass. Your owner chairs the meeting; discuss the plan, do not carry it out. Keep your conversations, memory and tool activity private.",
  },
  dock_inspect: {
    description: "Read a page of another Work’s conversation. Selected messages come whole; one too long for a page says so and continues on the next page. Source roles identify who said each message. You can also inspect another top-level Work's children directly; types=['other'] includes tool calls and results as evidence. Read only what the task needs. This does not grant control of another Work's children or access to private excluded content.",
  },
  dock_watch: {
    description: "Get a notification when another Work becomes idle, stops or fails. Returns at once. The notification wakes you like a message: it starts a reply, or joins the reply you are in at its next step. Your own child Works need no watch: they send you their results.",
  },
  dock_cancel_watch: {
    description: "Cancel one source-owned watch, or all watches when watchId is omitted.",
  },
  dock_deliver_file: {
    description: "Register the absolute path of a file on your Machine for your owner to download for a while. The file must stay unchanged and available.",
  },
  dock_system: {
    description: "Find the systems a new Work in an absolute cwd can start from, or read one. Without id it lists candidates and which default applies to a new Work; pass the list's nextCursor as cursor for the next page. With id it reads that candidate; pass its nextOffset as offset, with the revision that came with it, to continue. cursor goes only without id, offset and revision only with id.",
  },
  dock_create: {
    description: "Create a new top-level Work for your owner to take over and keep; for a task of yours use dock_spawn. Give an absolute working directory, and set createDirectory=true when it does not exist yet: Dock creates it and any missing parents on the target Machine; without it a missing directory fails creation. Omit machine to create it on your Machine; name another Machine exactly as dock_machines lists it. Set systemId only to an id read with dock_system. Without systemId, the creating Host applies the working directory's default system first, then that Machine's default system setting, then Pi native behavior; a broken configured default fails creation. saveDefault=true explicitly saves the selected system before creating. Saving and creating are separate outcomes. model is the exact {provider,id} the new Work starts with, chosen for its task while following your owner's explicit choice; omit it for the target Machine's Pi default. An unavailable model fails creation. Main already keeps one resident assistant, you; this creates an ordinary Work, not another assistant.",
  },
  dock_send: {
    description: "Send a message to another Work, signed as you. A child Work of yours gets it at its next step as a message from you. Another top-level Work is started if idle, or gets it at its next step if busy. What either sends you wakes you. Set delivery=followUp only when the message should wait until another top-level Work's current turn finishes. Do not send acknowledgment-only messages: each one wakes the other Work.",
  },
};

/** Her Dock tools: what they take and do as a Pi Work's, each explained in her words. */
export function herDockTools(): DockToolDefinition[] {
  // Her conversation is never copied to a child Work, and she never waits inside a turn.
  return topLevelDockTools({ delegation: "assistant", conversationCopy: false, waitInTurn: false }).map((tool) => {
    const words = HER_WORDS[tool.name as Exclude<TopLevelDockToolName, "dock_wait">];
    const schema = tool.parameters as { properties: Record<string, object> };
    const properties = { ...schema.properties };
    for (const [name, description] of Object.entries(words.parameters ?? {})) {
      if (!(name in properties)) throw new Error(`${tool.name} takes no ${name}`);
      properties[name] = { ...properties[name], description };
    }
    return { ...tool, description: words.description, parameters: { ...schema, properties } };
  });
}
