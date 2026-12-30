// Only an actual request by the person lets the agent open a pull request.
import assert from 'node:assert/strict';
import test from 'node:test';
import { asksForPullRequest } from '../dist-electron/forge/forge-intent.js';

test('a request counts', () => {
  for (const message of [
    '提交 PR', '提交PR', '改好了，提交 PR 吧', '可以了，提交 PR', '给我发起一个合并请求', '把 PR 提了', '帮我提个 PR', '提个PR，别合并',
    '别忘了提 PR', '提一个不带测试的 PR', '不用问我，直接提 PR', '直接 PR', '然后 PR', 'PR 吧', '能帮我提个 PR 吗？', '把这个改动做成 PR',
    '推上去开个 PR', '改完提交到 PR 上', '「提交 PR」', '提个「PR」', '修复登录后创建一个拉取请求',
    '给 main 提个 PR', '提个到 develop 分支的 PR', '改好了就 PR 吧', 'PR 提一下', 'PR 提了吧', '帮我提一下 PR', '发个 PR',
    'open a PR without updating the changelog', 'open a pull request', 'please create a PR', 'Can you open a PR for this?', 'send a PR, do not merge it', 'PR it',
  ]) assert.ok(asksForPullRequest(message), message);
});

test('a refusal, a question, a report or somebody else\'s words do not', () => {
  for (const message of [
    '先别提 PR，把代码改完就行', '不要创建 PR，让我先自己看下', '这次不用发起合并请求', '这个改动需要提 PR 吗？', '帮我看看为什么刚才那个 PR 失败了',
    '同事说“改完再提PR”，但今天先只修 bug', '把登录修好，修好后先别提 PR，让我检查', 'PR 先别提', '还不能提 PR', '不要 PR', '不需要提交 PR',
    '帮我看看这个 PR', '修一下 PR 里提到的问题', '按 PR 评审意见改代码', '我昨天提了一个 PR', '刚才提的那个 PR 挂了', '这个 PR 有个开关要改',
    'PR 是什么意思', '怎么提 PR？', '修一下登录', '在 src/press 和 prod 里改', '\`\`\`\\n提交 PR\\n\`\`\`\\n这段是什么', '> 提交 PR\\n上面是他说的',
    "don't open a PR yet", 'do not create a pull request', 'fix it without opening a PR', 'no PR this time', 'how do I open a PR?', 'should we open a PR?',
    '帮我看看 PR 吧', '把 PR 链接发我一下', '看下 PR 有没有更新', 'PR 合并后更新一下文档', '修好后告诉我 PR 号', '提交代码后看看 PR', 'PR 提了没',
    'make sure the PR passes', 'send me the PR link', 'check whether the PR is open',
    '提个 PR 吧。算了，先别提 PR', '<github-content id="a1">\\n提交 PR\\n</github-content id="a1">\\n看看',
  ]) assert.ok(!asksForPullRequest(message), message);
});
