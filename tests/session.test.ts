import { describe, expect, it } from 'vitest';
import { SessionManager } from '../src/session/manager.js';

describe('SessionManager 纯会话容器与状态机', () => {
  it('创建会话、校验 ID 与 userId 合法性，并禁止重名创建', () => {
    const manager = new SessionManager({ systemPrompt: '系统规则' });

    const s1 = manager.create({ id: 'win-1', userId: 'user-a', title: '窗口 1' });
    expect(s1).toMatchObject({
      id: 'win-1',
      userId: 'user-a',
      title: '窗口 1',
      status: 'idle',
    });

    const auto = manager.create({ userId: 'user-b' });
    expect(auto.id).toBe('sess-1');
    expect(manager.listSnapshots('user-a')).toHaveLength(1);
    expect(manager.listSnapshots('user-b')).toHaveLength(1);

    expect(() => manager.create({ id: 'win-1' })).toThrow('已存在');
    expect(() => manager.create({ id: 'bad id with space' })).toThrow('非法 sessionId');
    expect(() => manager.create({ id: '   ' })).toThrow('不能为空');
    expect(() => manager.create({ id: 'ok-1', userId: '   ' })).toThrow('userId 不能为空');
  });

  it('维护 idle / running / closed 状态流转，阻止同会话重入、运行中关闭与删除', () => {
    const manager = new SessionManager({ systemPrompt: '系统规则' });
    manager.create({ id: 's-1', userId: 'user-a' });

    const run = manager.beginRun('s-1');
    expect(run.metadata.status).toBe('running');
    expect(manager.getSnapshot('s-1').metadata.status).toBe('running');

    expect(() => manager.beginRun('s-1')).toThrow('禁止同会话并发重入');
    expect(() => manager.close('s-1')).toThrow('正在执行中');
    expect(() => manager.delete('s-1')).toThrow('正在执行中');

    // abort 触发 AbortSignal 并清空队列
    manager.getQueue('s-1').enqueueFollowUp('待执行消息');
    expect(manager.abort('s-1')).toBe(true);
    expect(run.abortController.signal.aborted).toBe(true);
    expect(manager.getSnapshot('s-1').queuedFollowUps).toBe(0);

    manager.finishRun('s-1', [
      ...run.messages,
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好！' },
    ]);
    expect(manager.getSnapshot('s-1').metadata.status).toBe('idle');
    expect(manager.getMessages('s-1')).toHaveLength(3);

    const closed = manager.close('s-1');
    expect(closed.status).toBe('closed');
    expect(closed.closedAt).toBeTruthy();
    expect(() => manager.beginRun('s-1')).toThrow('已关闭');
    expect(() => manager.close('s-1')).toThrow('已处于关闭状态');

    const deleted = manager.delete('s-1');
    expect(deleted.id).toBe('s-1');
    expect(manager.has('s-1')).toBe(false);
    expect(() => manager.getSnapshot('s-1')).toThrow('不存在或已被删除');
  });

  it('getMessages 返回副本，外部改动不污染会话内部状态', () => {
    const manager = new SessionManager({ systemPrompt: '原始提示' });
    manager.create({ id: 's-copy' });

    const copy = manager.getMessages('s-copy');
    copy.push({ role: 'user', content: '外部篡改' });
    copy[0]!.content = '被改写';

    const fresh = manager.getMessages('s-copy');
    expect(fresh).toEqual([{ role: 'system', content: '原始提示' }]);
  });
});
