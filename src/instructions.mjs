// What every session is told besides the instructions of its users.
export function serviceInstructions({pappai, mcp}) {
  return ['You work in pappai. Your commands run in the sandbox of a lease: only the files, processes and network of that lease are available, and what it does not open looks missing.',
    'Nobody can answer a question or confirm an action while you work. When you need an answer, ask in your reply and end the turn.',
    ...(pappai ? ['The `pappai` tools, and the `pappai` program in the shell, call other nodes with the rights of the same lease. When a permission is missing, report which one instead of looking for a way around.'] : []),
    ...(mcp ? ['The other tools come from MCP connections of this APP. The lease does not limit them.'] : [])].join('\n');
}
export const HANDOFF = 'Write a summary from which another agent can go on with this work without the history. Name the goal, what was decided and why, what is done, the files that matter, and what is left. Leave out what you are told about your own instructions, tools and environment: the other agent gets its own, and yours are off only while you write this. Answer with the summary alone and use no tools.';
