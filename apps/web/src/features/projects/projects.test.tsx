import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '@/lib/api';
import { makeVersion } from '@/features/import/fixtures';
import { ProjectDetail } from './ProjectDetail';
import { ProjectList } from './ProjectList';
import { ProjectSettings } from './ProjectSettings';

afterEach(cleanup);

const project = {
  id: 'p1',
  name: '<b>Proto</b>',
  ownerId: 'u1',
  headVersionId: null,
  createdAt: '2026-01-01T00:00:00Z',
};

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe('ProjectList', () => {
  it('lists, creates, and deletes with inline confirm; names are plain text', async () => {
    const listProjects = vi.fn().mockResolvedValue({ projects: [project] });
    const createProject = vi.fn().mockResolvedValue({ project: { ...project, id: 'p2' } });
    const deleteProject = vi.fn().mockResolvedValue(undefined);
    const onOpenProject = vi.fn();
    const { container } = wrap(
      <ProjectList
        onOpenProject={onOpenProject}
        api={{ listProjects, createProject, deleteProject } as unknown as Api}
      />,
    );
    expect(await screen.findByText('<b>Proto</b>')).toBeInTheDocument();
    expect(container.querySelector('b')).toBeNull();
    await userEvent.click(screen.getByText('<b>Proto</b>'));
    expect(onOpenProject).toHaveBeenCalledWith('p1');

    await userEvent.type(screen.getByLabelText('新專案名稱'), ' New ');
    await userEvent.click(screen.getByRole('button', { name: '建立專案' }));
    await waitFor(() => expect(createProject).toHaveBeenCalledWith('New'));
    await waitFor(() => expect(onOpenProject).toHaveBeenCalledWith('p2'));

    await userEvent.click(screen.getByRole('button', { name: /^刪除/ }));
    expect(deleteProject).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: '確認刪除' }));
    expect(deleteProject).toHaveBeenCalledWith('p1');
  });
});

describe('ProjectDetail', () => {
  it('shows versions, opens, expands report, deletes', async () => {
    const v = makeVersion({ id: 'v1', number: 3 });
    const getProject = vi.fn().mockResolvedValue({ project, versions: [v] });
    const deleteVersion = vi.fn().mockResolvedValue(undefined);
    const onOpenVersion = vi.fn();
    wrap(
      <ProjectDetail
        projectId="p1"
        onOpenVersion={onOpenVersion}
        api={{ getProject, deleteVersion } as unknown as Api}
      />,
    );
    expect(await screen.findByText('v3')).toBeInTheDocument();
    expect(screen.getByText('1 頁')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '開啟 v3' }));
    expect(onOpenVersion).toHaveBeenCalledWith(3);
    await userEvent.click(screen.getByRole('button', { name: /安全性與 CDN/ }));
    expect(screen.getByText('安全性報告')).toBeInTheDocument();
    expect(screen.getByText('允許的 CDN')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '刪除 v3' }));
    await userEvent.click(screen.getByRole('button', { name: '確認刪除' }));
    expect(deleteVersion).toHaveBeenCalledWith('v1');
    await userEvent.click(screen.getByRole('button', { name: '匯入新版本' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('版本時間軸：新的在上、標示目前版本與來源；舊版可還原、可與上一版比較', async () => {
    const v1 = makeVersion({ id: 'v1', number: 1, message: '<i>初版</i>' });
    const v2 = makeVersion({ id: 'v2', number: 2, parentVersionId: 'v1' });
    const v3 = makeVersion({
      id: 'v3',
      number: 3,
      parentVersionId: 'v2',
      source: 'restore',
      message: '還原自 v1',
    });
    const getProject = vi.fn().mockResolvedValue({
      project: { ...project, headVersionId: 'v3' },
      versions: [v1, v2, v3],
    });
    const restoreVersion = vi.fn().mockResolvedValue({ version: v3 });
    const versionDiff = vi.fn().mockResolvedValue({
      base: { id: 'v1', number: 1 },
      target: { id: 'v2', number: 2 },
      identical: false,
      changes: [{ path: 'index.html', change: 'modified', textDiffable: true }],
      unchangedCount: 0,
    });
    const versionFileDiff = vi.fn().mockResolvedValue({
      path: 'index.html',
      change: 'modified',
      tooComplex: false,
      hunks: [
        {
          baseStart: 1,
          baseLines: 1,
          targetStart: 1,
          targetLines: 1,
          lines: [
            { op: '-', text: '<h1>舊</h1>' },
            { op: '+', text: '<h1>新</h1>' },
          ],
        },
      ],
    });
    const { container } = wrap(
      <ProjectDetail
        projectId="p1"
        onOpenVersion={vi.fn()}
        api={{ getProject, restoreVersion, versionDiff, versionFileDiff } as unknown as Api}
      />,
    );
    await screen.findByText('v3');
    const numbers = [...container.querySelectorAll('li .font-mono.text-lg')].map(
      (e) => e.textContent,
    );
    expect(numbers).toEqual(['v3', 'v2', 'v1']);
    expect(screen.getAllByText('目前版本')).toHaveLength(1);
    expect(screen.getByText('還原', { selector: '.chip' })).toBeInTheDocument();
    // 版本說明以純文字呈現
    expect(screen.getByText('<i>初版</i>')).toBeInTheDocument();
    expect(container.querySelector('li i')).toBeNull();

    // 目前版本沒有還原按鈕；第一版沒有可比較的上一版
    expect(screen.queryByRole('button', { name: '還原成 v3' })).toBeNull();
    expect(screen.queryByRole('button', { name: '比較 v1' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: '還原成 v1' }));
    expect(restoreVersion).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: '確認還原' }));
    await waitFor(() => expect(restoreVersion).toHaveBeenCalledWith('v1'));

    await userEvent.click(screen.getByRole('button', { name: '比較 v2' }));
    expect(await screen.findByRole('dialog', { name: '比較版本' })).toBeInTheDocument();
    expect(versionDiff).toHaveBeenCalledWith('v2', 'v1');
    expect(await screen.findByText('1 個檔案有變更，0 個未變更。')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /index\.html/ }));
    expect(await screen.findByText('<h1>新</h1>')).toBeInTheDocument();
    expect(versionFileDiff).toHaveBeenCalledWith('v2', 'v1', 'index.html');
    expect(screen.getByRole('dialog').querySelector('h1')).toBeNull();
  });
});

describe('ProjectSettings', () => {
  it('deletes project after confirm and calls onDeleted', async () => {
    const getProject = vi.fn().mockResolvedValue({ project, versions: [] });
    const deleteProject = vi.fn().mockResolvedValue(undefined);
    const onDeleted = vi.fn();
    wrap(
      <ProjectSettings
        projectId="p1"
        onDeleted={onDeleted}
        api={{ getProject, deleteProject } as unknown as Api}
      />,
    );
    await screen.findByText('<b>Proto</b>');
    await userEvent.click(screen.getByRole('button', { name: '刪除專案' }));
    await userEvent.click(screen.getByRole('button', { name: '確認刪除專案' }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalled());
    expect(deleteProject).toHaveBeenCalledWith('p1');
  });
});
