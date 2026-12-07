import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { FolderGit2, FolderPlus, SquareArrowOutUpRight, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useSDK } from '@/hooks/use-sdk';
import { useCreateWorkspace } from '@/hooks/use-create-workspace';
import { useUIStore } from '@/stores/ui-store';
import { switchWorkspace } from '@/lib/switch-workspace';
import { openWorkspaceInNewWindow } from '@/lib/window-actions';
import { hasDesktopWindowApi } from '@/lib/window-context';
import { useI18n } from '@/i18n';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import type { Workspace } from '@pi/types';

export function WorkspaceDropdown() {
  const { t } = useI18n();
  const sdk = useSDK();
  const queryClient = useQueryClient();
  const activeWorkspaceId = useUIStore((s) => s.activeWorkspaceId);
  const setActiveWorkspace = useUIStore((s) => s.setActiveWorkspace);
  const [deleteTarget, setDeleteTarget] = useState<Workspace | null>(null);
  const createWorkspace = useCreateWorkspace();

  const { data: workspaces, isLoading } = useQuery({
    queryKey: ['workspaces'],
    queryFn: () => sdk.workspace.list(),
  });

  // A persisted activeWorkspaceId can point at a workspace that no longer
  // exists (directory deleted, or the workspace was removed). The services
  // swallow fs errors and return empty arrays, so the file tree and session
  // list silently render as "empty" with no way for the user to tell. Fall
  // back to the first available workspace instead of leaving a dead id.
  useEffect(() => {
    if (!workspaces) return;
    if (activeWorkspaceId && workspaces.some((w) => w.id === activeWorkspaceId)) return;
    // Don't clobber a deliberate "no workspace" state on a fresh install with
    // zero workspaces — there is nothing to fall back to.
    if (!activeWorkspaceId && workspaces.length === 0) return;
    const fallback = workspaces[0]?.id;
    if (fallback) switchWorkspace(sdk, queryClient, fallback);
    else setActiveWorkspace(null);
  }, [workspaces, activeWorkspaceId, setActiveWorkspace, sdk, queryClient]);

  const deleteMutation = useMutation({
    mutationFn: (id: string) => sdk.workspace.delete(id),
    onSuccess: () => {
      if (deleteTarget && deleteTarget.id === activeWorkspaceId) {
        // Switch to the next available workspace
        const remaining = queryClient
          .getQueryData<Workspace[]>(['workspaces'])
          ?.filter((w) => w.id !== deleteTarget.id);
        if (remaining && remaining.length > 0) {
          switchWorkspace(sdk, queryClient, remaining[0].id);
        } else {
          setActiveWorkspace(null);
        }
      }
      queryClient.invalidateQueries({ queryKey: ['workspaces'] });
      setDeleteTarget(null);
    },
  });

  const activeWorkspaceName = workspaces?.find((w) => w.id === activeWorkspaceId)?.name;

  if (isLoading) {
    return <Skeleton className="h-8 w-full" />;
  }

  // Nothing to select yet. A dropdown would open onto an empty menu, and on a
  // fresh install the only possible action is choosing the first folder — the
  // workspace IS that folder. Render the action itself instead of a menu that
  // cannot drop anything down.
  if (!workspaces || workspaces.length === 0) {
    return (
      <Button
        variant="ghost"
        size="sm"
        className="h-8 w-auto min-w-0 gap-1.5 px-2"
        onClick={() => createWorkspace.mutate()}
        disabled={createWorkspace.isPending}
        aria-label={t('选择工作区')}
      >
        <FolderPlus className="h-4 w-4 shrink-0" />
        <span className="truncate">
          {createWorkspace.isPending ? t('正在打开…') : t('选择工作区…')}
        </span>
      </Button>
    );
  }

  return (
    <>
      <Select
        value={activeWorkspaceId ?? undefined}
        onValueChange={(id) => switchWorkspace(sdk, queryClient, id)}
      >
        <SelectTrigger
          data-workspace-trigger
          // w-auto, not w-full: the icon/name/chevron sit next to each other.
          // min-w-0 + [&>span]:min-w-0 let the name ellipsize when the whole
          // group is clamped by the title bar's max-width.
          className="h-8 w-auto min-w-0 max-w-full gap-1.5 border-0 bg-transparent px-2 hover:bg-accent [&>span]:min-w-0"
          aria-label={t('选择工作区')}
          title={activeWorkspaceName}
        >
          <FolderGit2 className="h-4 w-4 shrink-0 text-muted-foreground" />
          {/* Explicit children override Radix's default, which mirrors the
              selected item's full text (name + session count). The trigger is
              a tight title-bar slot — the count belongs in the list, where it
              helps you pick, not here where it truncates the name. */}
          <SelectValue placeholder={t('选择工作区…')}>{activeWorkspaceName}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {workspaces?.map((ws) => (
            <div key={ws.id} className="flex items-center w-full">
              <SelectItem value={ws.id} className="flex-1" data-workspace-id={ws.id}>
                <div className="flex items-center gap-2">
                  <span className="truncate">{ws.name}</span>
                  <span className="text-xs text-muted-foreground shrink-0">
                    {t('{count} 个会话', { count: ws.sessionCount })}
                  </span>
                </div>
              </SelectItem>
              {hasDesktopWindowApi() && (
                <button
                  className="shrink-0 p-1 rounded hover:bg-accent transition-colors"
                  aria-label={t('在新窗口打开')}
                  title={t('在新窗口打开')}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    openWorkspaceInNewWindow(ws.id);
                  }}
                >
                  <SquareArrowOutUpRight className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                className="shrink-0 p-1 mr-1 rounded hover:bg-destructive/10 hover:text-destructive transition-colors"
                aria-label={t('删除工作区 {name}', { name: ws.name })}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  setDeleteTarget(ws);
                }}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </SelectContent>
      </Select>

      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('删除工作区')}</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget
                ? deleteTarget.sessionCount > 0
                  ? t('这会永久删除 {name} 及其中的 {count} 个会话。此操作无法撤销。', {
                      name: deleteTarget.name,
                      count: deleteTarget.sessionCount,
                    })
                  : t('这会永久删除 {name}。此操作无法撤销。', { name: deleteTarget.name })
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('取消')}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}
              disabled={deleteMutation.isPending}
            >
              {deleteMutation.isPending ? t('正在删除…') : t('删除')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
