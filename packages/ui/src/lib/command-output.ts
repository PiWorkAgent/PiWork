/**
 * Render a host slash command's result (/help, /config, /model, …) as Markdown.
 *
 * The transcript already shows the command itself as an outgoing message, so
 * the output is only the payload: sections and items, no repeated `/command`
 * heading or subtitle the sender just typed.
 */
export interface CommandOutputItem {
  name: string;
  desc?: string;
}

export interface CommandOutputSection {
  title: string;
  items: CommandOutputItem[];
}

export function formatCommandOutputMarkdown(sections: CommandOutputSection[]): string {
  const lines: string[] = [];
  for (const section of sections) {
    if (section.items.length === 0) continue;
    if (lines.length > 0) lines.push('');
    lines.push(`### ${section.title}`);
    for (const item of section.items) {
      lines.push(item.desc ? `- \`${item.name}\` — ${item.desc}` : `- \`${item.name}\``);
    }
  }
  return lines.join('\n');
}
