import { create } from 'zustand';
import type { SlashCommand } from '@pi/types';
import { t, type MessageKey } from '@/i18n';

export interface RegisteredCommand extends SlashCommand {
  /** 'host' or a pluginId. */
  source: string;
}

/**
 * Host-built-in slash commands (the host is the zeroth contributor).
 * Handlers live in the composer (they need composer context); this registry
 * owns the declarative command list that the slash menu renders.
 */
export const HOST_COMMANDS: RegisteredCommand[] = [
  { id: 'cmd-compact', name: '/compact', description: 'Compact conversation context', category: 'pi', source: 'host' },
  { id: 'cmd-model', name: '/model', description: 'Switch the AI model', category: 'pi', source: 'host' },
  // pi's built-in interactive commands that have a desktop equivalent. pi
  // implements these in its TUI, not in the SDK, so each one is mapped to a
  // host action here rather than forwarded to the session.
  { id: 'cmd-pi-settings', name: '/settings', description: 'Open settings', category: 'pi', source: 'host' },
  { id: 'cmd-pi-thinking', name: '/thinking', description: 'Set thinking level', category: 'pi', source: 'host' },
  { id: 'cmd-pi-new', name: '/new', description: 'Start a new session', category: 'pi', source: 'host' },
  { id: 'cmd-pi-name', name: '/name', description: 'Set session display name', category: 'pi', source: 'host' },
  { id: 'cmd-pi-session', name: '/session', description: 'Show session info and stats', category: 'pi', source: 'host' },
  { id: 'cmd-pi-hotkeys', name: '/hotkeys', description: 'Show all keyboard shortcuts', category: 'pi', source: 'host' },
  { id: 'cmd-pi-copy', name: '/copy', description: 'Copy last agent message to clipboard', category: 'pi', source: 'host' },
  { id: 'cmd-pi-login', name: '/login', description: 'Configure provider authentication', category: 'pi', source: 'host' },
  { id: 'cmd-pi-logout', name: '/logout', description: 'Remove provider authentication', category: 'pi', source: 'host' },
  { id: 'cmd-pi-reload', name: '/reload', description: 'Reload extensions, skills, prompts, and context', category: 'pi', source: 'host' },
];

/**
 * Host command copy. Descriptions live here rather than in HOST_COMMANDS so a
 * language switch re-renders them (the registry is created once, at startup).
 * Plugin commands keep their own description — that text belongs to the plugin.
 */
const HOST_COMMAND_DESCRIPTIONS: Record<string, MessageKey> = {
  '/compact': '压缩对话上下文',
  '/model': '切换 AI 模型',
  '/settings': '打开设置',
  '/thinking': '设置思考等级',
  '/new': '新建会话',
  '/name': '重命名当前会话',
  '/session': '显示会话信息',
  '/hotkeys': '显示快捷键',
  '/copy': '复制上一条回复',
  '/login': '登录服务商',
  '/logout': '退出服务商登录',
  '/reload': '重载扩展、技能、模板与上下文',
};

export function commandDescription(
  command: { name: string; description?: string },
  t: (key: MessageKey) => string,
): string {
  const key = HOST_COMMAND_DESCRIPTIONS[command.name];
  return key ? t(key) : (command.description ?? '');
}

export const COMMAND_CATEGORY_LABELS: Record<string, MessageKey> = {
  chat: '对话',
  skill: '技能',
  config: '配置',
  plugin: '插件',
  session: '会话命令',
  pi: 'Pi 命令',
  other: '其他',
};

interface CommandStoreState {
  commands: RegisteredCommand[];
  setPluginCommands: (pluginId: string, cmds: { name: string; title?: string; description?: string }[]) => void;
}

export const useCommandStore = create<CommandStoreState>()((set) => ({
  commands: HOST_COMMANDS,

  setPluginCommands: (pluginId, cmds) =>
    set((s) => ({
      commands: [
        ...s.commands.filter((c) => c.source !== pluginId),
        ...cmds.map((c) => ({
          id: `cmd-${pluginId}-${c.name}`,
          name: c.name,
          description: c.description ?? c.title ?? t('插件 {id} 命令', { id: pluginId }),
          category: 'plugin' as const,
          source: pluginId,
        })),
      ],
    })),
}));
