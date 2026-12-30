import { useMemo, useState, useSyncExternalStore } from 'react';
import { useForgeRead } from '../../hooks/useForgeRead';
import { missingPatchReason, type PullRequestRef } from '../../lib/code-review-model';
import { failureText } from '../../lib/forge-model';
import { splitRepoPath } from '../../lib/git-panel-model';
import { terminalSessionStore } from '../../lib/terminal-session-store';
import { diffDisplayRows } from '../../lib/unified-diff-model';
import type { ForgeFailure, ForgeFileChange, ForgeFilePage } from '../../types';
import { UnifiedDiffView } from '../diff/UnifiedDiffView';
import { LoadingSpinner } from '../ui';
import { FailureNotice } from './forge-parts';
import { WebLink } from './ForgeMarkdown';

const STATUS = {
  added: { letter: 'A', label: '新增' }, removed: { letter: 'D', label: '删除' },
  renamed: { letter: 'R', label: '重命名' }, modified: { letter: 'M', label: '修改' },
} as const;

export function PullRequestFiles({ target, headOid, total, url }: { target: PullRequestRef; headOid: string; total: number; url: string }) {
  const read = (page: number) => window.vibeMeet.forge?.pullRequestFiles({ ...target, page });
  const { data, failure, refresh } = useForgeRead<ForgeFilePage>(`${target.repo}#${target.number}@${headOid}`, () => read(1));
  const [extra, setExtra] = useState<{ after: ForgeFilePage; files: ForgeFileChange[]; page: number; more: boolean } | null>(null);
  const [loading, setLoading] = useState(false);
  const [moreFailure, setMoreFailure] = useState<ForgeFailure | null>(null);
  const [picked, setPicked] = useState<string | null>(null);

  if (!data) {
    return <div className="crv-empty">{failure ? <FailureNotice failure={failure} onRetry={refresh} /> : <LoadingSpinner size={18} label="正在读取差异" />}</div>;
  }
  const rest = extra?.after === data ? extra : null;
  const files = [...data.files, ...rest?.files ?? []];
  const more = rest ? rest.more : data.more;
  const file = files.find(({ path }) => path === picked) ?? files[0];

  const loadMore = async () => {
    setLoading(true);
    setMoreFailure(null);
    const page = (rest?.page ?? 1) + 1;
    const reply = await read(page)?.catch(() => null);
    setLoading(false);
    if (reply?.ok) setExtra({ after: data, files: [...rest?.files ?? [], ...reply.value.files], page, more: reply.value.more });
    else setMoreFailure(reply?.failure ?? { code: 'bad_response', message: '读取 GitHub 失败' });
  };

  if (!file) return <div className="crv-empty"><span>这个 PR 没有文件改动</span></div>;
  return (
    <div className="crv-files">
      <nav className="crv-file-list" aria-label="改动的文件">
        <p className="crv-note">{more ? `已显示 ${files.length} / ${total} 个文件` : `${files.length} 个文件`}</p>
        {files.map((item) => {
          const { name, dir } = splitRepoPath(item.path);
          return (
            <button key={item.path} type="button" className="crv-file" aria-current={item === file || undefined} title={item.path} onClick={() => setPicked(item.path)}>
              <b data-status={item.status} title={STATUS[item.status].label}>{STATUS[item.status].letter}</b>
              <span>{name}<small>{dir}</small></span>
              <em><span className="crv-add">+{item.additions}</span> <span className="crv-del">-{item.deletions}</span></em>
            </button>
          );
        })}
        {moreFailure && <p className="crv-note is-error" role="alert">{failureText(moreFailure)}</p>}
        {more && <button type="button" className="crv-more" disabled={loading} onClick={() => void loadMore()}>{loading ? '正在读取…' : '加载更多文件'}</button>}
      </nav>
      <FileDiff key={file.path} file={file} url={url} />
    </div>
  );
}

function FileDiff({ file, url }: { file: ForgeFileChange; url: string }) {
  const appearance = useSyncExternalStore(terminalSessionStore.subscribeAppearance, terminalSessionStore.getAppearance);
  const rows = useMemo(() => (file.patch ? diffDisplayRows(file.patch, { headers: 'drop' }).rows : []), [file.patch]);
  const reason = missingPatchReason(file);
  return (
    <section className="crv-diff" aria-label={file.path}>
      <header>
        <code>{file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}</code>
      </header>
      {reason ? <div className="crv-empty"><span>{reason}</span><WebLink url={`${url}/files`}>到 GitHub 查看</WebLink></div>
        : <UnifiedDiffView rows={rows} path={file.path} layout="fill" appearance={appearance} ariaLabel={`${file.path} 的差异`} />}
    </section>
  );
}
